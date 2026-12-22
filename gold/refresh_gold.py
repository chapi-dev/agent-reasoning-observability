"""Refresh the reasoning gold tables and publish them to a Fabric Lakehouse.

Every run (schedule it every ~10 minutes):
  1. runs the ``.set-or-append`` commands of kql/03-gold.kql in the Eventhouse (one snapshot per
     table, stamped with RefreshedAt; the Data Agent reads the latest one);
  2. writes the latest snapshot of each Gold_* table as a native Delta table in the Lakehouse
     (Gold_ReasoningSteps -> gold_reasoning_steps), which the Fabric app and Power BI read through
     the SQL analytics endpoint;
  3. asks the SQL analytics endpoint to sync its metadata, so readers see the new snapshot.

Identity (managed identity in production, your az login locally): Admin on the KQL database
(UnrestrictedViewer too if GenAIContentRestricted has restricted view access) and Contributor on
the Lakehouse workspace.

    pip install azure-identity deltalake pyarrow
    python refresh_gold.py --cluster https://<eventhouse>.kusto.fabric.microsoft.com --database <db> \
        --lakehouse-uri abfss://<workspace id>@onelake.dfs.fabric.microsoft.com/<lakehouse id> \
        --sql-endpoint <workspace id>/<sql endpoint id>
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

KUSTO_SCOPE = "https://kusto.kusto.windows.net/.default"
STORAGE_SCOPE = "https://storage.azure.com/.default"
FABRIC_API = "https://api.fabric.microsoft.com/v1"
FABRIC_SCOPE = "https://api.fabric.microsoft.com/.default"
DEFAULT_KQL = Path(__file__).resolve().parent.parent / "kql" / "03-gold.kql"


def snapshot_commands(text: str) -> list[str]:
    """The .set-or-append commands of a KQL script (a command starts with '.' at column 0)."""
    commands: list[str] = []
    current: list[str] | None = None
    for line in text.splitlines():
        if line.startswith("."):
            if current:
                commands.append("\n".join(current).strip())
            current = [line]
        elif current is not None and not line.lstrip().startswith("//"):
            current.append(line)
    if current:
        commands.append("\n".join(current).strip())
    return [c for c in commands if c.startswith(".set-or-append ")]


def _credential(client_id: str | None):
    from azure.identity import DefaultAzureCredential, ManagedIdentityCredential

    return ManagedIdentityCredential(client_id=client_id) if client_id else DefaultAzureCredential()


def kusto(cluster: str, database: str, csl: str, token: str, endpoint: str = "mgmt", retries: int = 5) -> dict:
    """Runs a management command (or a query with endpoint="query"); retries throttling and 5xx."""
    body = json.dumps({"db": database, "csl": csl}).encode("utf-8")
    for attempt in range(retries + 1):
        request = urllib.request.Request(f"{cluster.rstrip('/')}/v1/rest/{endpoint}", data=body, method="POST",
                                         headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json; charset=utf-8"})
        try:
            with urllib.request.urlopen(request, timeout=300) as response:  # noqa: S310 (https endpoint)
                return json.loads(response.read() or b"{}")
        except urllib.error.HTTPError as error:
            if attempt == retries or not (error.code == 429 or error.code >= 500):
                raise
            time.sleep(min(60.0, 2.0 * 2**attempt))
    raise AssertionError("unreachable")


def lakehouse_table_name(gold_table: str) -> str:
    """Gold_ReasoningSteps -> gold_reasoning_steps."""
    return "gold_" + re.sub(r"(?<=[a-z0-9])([A-Z])", r"_\1", gold_table.removeprefix("Gold_")).lower()


def _value(kusto_type: str, value):
    if value is None:
        return None
    if kusto_type == "datetime":
        main, _, frac = value.rstrip("Z").partition(".")
        return datetime.fromisoformat(f"{main}.{(frac + '000000')[:6]}").replace(tzinfo=timezone.utc)
    if kusto_type in ("real", "decimal"):
        return float(value)
    if kusto_type in ("string", "dynamic", "guid", "timespan") and not isinstance(value, str):
        return json.dumps(value)
    return value


def to_arrow(columns: list[dict], rows: list[list]):
    import pyarrow as pa

    types = {"int": pa.int32(), "long": pa.int64(), "real": pa.float64(), "decimal": pa.float64(),
             "datetime": pa.timestamp("us", tz="UTC"), "bool": pa.bool_()}
    arrays, fields = [], []
    for i, column in enumerate(columns):
        arrow_type = types.get(column["ColumnType"], pa.string())
        arrays.append(pa.array([_value(column["ColumnType"], row[i]) for row in rows], type=arrow_type))
        fields.append(pa.field(column["ColumnName"], arrow_type))
    return pa.Table.from_arrays(arrays, schema=pa.schema(fields))


def publish(cluster: str, database: str, table: str, lakehouse_uri: str, token: str, storage_token: str) -> int:
    from deltalake import write_deltalake

    latest = f"{table} | where RefreshedAt == toscalar({table} | summarize max(RefreshedAt))"
    result = kusto(cluster, database, latest, token, endpoint="query")["Tables"][0]
    data = to_arrow(result["Columns"], result["Rows"])
    write_deltalake(f"{lakehouse_uri.rstrip('/')}/Tables/{lakehouse_table_name(table)}", data, mode="overwrite",
                    schema_mode="overwrite", storage_options={"bearer_token": storage_token, "use_fabric_endpoint": "true"})
    return data.num_rows


def sync_sql_endpoint(sql_endpoint: str, credential, timeout: int = 300) -> None:
    workspace_id, endpoint_id = sql_endpoint.split("/", 1)
    headers = {"Authorization": f"Bearer {credential.get_token(FABRIC_SCOPE).token}", "Content-Type": "application/json"}
    url = f"{FABRIC_API}/workspaces/{workspace_id}/sqlEndpoints/{endpoint_id}/refreshMetadata"
    with urllib.request.urlopen(urllib.request.Request(url, data=b"{}", headers=headers, method="POST"), timeout=timeout) as response:  # noqa: S310
        location = response.headers.get("Location") if response.status == 202 else None
    deadline = time.monotonic() + timeout
    while location and time.monotonic() < deadline:  # long-running operation
        time.sleep(5)
        with urllib.request.urlopen(urllib.request.Request(location, headers=headers), timeout=60) as poll:  # noqa: S310
            status = json.loads(poll.read() or b"{}").get("status")
        if status in ("Succeeded", "Failed", "Cancelled"):
            if status != "Succeeded":
                raise RuntimeError(f"SQL endpoint metadata sync {status}")
            return


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--cluster", default=os.environ.get("EVENTHOUSE_QUERY_URI"), required=not os.environ.get("EVENTHOUSE_QUERY_URI"))
    parser.add_argument("--database", default=os.environ.get("EVENTHOUSE_DATABASE"), required=not os.environ.get("EVENTHOUSE_DATABASE"))
    parser.add_argument("--kql-file", type=Path, default=DEFAULT_KQL)
    parser.add_argument("--client-id", default=os.environ.get("AZURE_CLIENT_ID"), help="user-assigned managed identity")
    parser.add_argument("--lakehouse-uri", default=os.environ.get("GOLD_LAKEHOUSE_URI"))
    parser.add_argument("--sql-endpoint", default=os.environ.get("GOLD_SQL_ENDPOINT"), help="<workspace id>/<sql endpoint id>")
    args = parser.parse_args(argv)

    credential = _credential(args.client_id)
    token = credential.get_token(KUSTO_SCOPE).token
    failures = 0
    tables = []
    for command in snapshot_commands(args.kql_file.read_text(encoding="utf-8")):
        table = command.split()[1]
        try:
            kusto(args.cluster, args.database, command, token)
            tables.append(table)
            print(f"snapshot  {table}")
        except Exception as error:  # noqa: BLE001 - report and continue
            failures += 1
            print(f"error     {table}: {str(error)[:200]}", file=sys.stderr)
    if args.lakehouse_uri:
        storage_token = credential.get_token(STORAGE_SCOPE).token
        for table in tables:
            try:
                print(f"published {lakehouse_table_name(table)} ({publish(args.cluster, args.database, table, args.lakehouse_uri, token, storage_token)} rows)")
            except Exception as error:  # noqa: BLE001
                failures += 1
                print(f"error     publish {table}: {str(error)[:200]}", file=sys.stderr)
    if args.sql_endpoint:
        try:
            sync_sql_endpoint(args.sql_endpoint, credential)
            print("synced    SQL analytics endpoint")
        except Exception as error:  # noqa: BLE001
            failures += 1
            print(f"error     SQL endpoint sync: {str(error)[:200]}", file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())

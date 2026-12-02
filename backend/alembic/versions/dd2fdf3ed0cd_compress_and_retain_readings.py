"""compress readings older than 14 days, keep one year

Two TimescaleDB background policies on the readings hypertable:

Columnstore compression. Chunks are converted from row storage to compressed
columnstore. Queries don't change: TimescaleDB reads both kinds of chunk
transparently.

- segmentby sensor_id: every query is "one sensor over a time range", so each
  sensor's rows are compressed together and a query decompresses only its own.
- orderby ts DESC: within a segment, timestamps are evenly spaced (10 min), so
  delta-of-delta encoding stores them almost for free, and smooth values
  compress well with Gorilla encoding.
- after 14 days: the simulator worker backfills at most SIM_MAX_CATCH_UP_DAYS
  (7) after downtime. Keeping two 7-day chunks uncompressed means it never has
  to write into a compressed chunk.

Retention. Chunks whose data is all older than one year are dropped whole
(drop_chunks), which is nearly free compared with DELETE-ing rows. One year
matches the longest rollup query the API allows (366 days) and bounds the table
at roughly 52 compressed weekly chunks.

Revision ID: dd2fdf3ed0cd
Revises: 9928971d196b
Create Date: 2026-12-02 00:09:09.619982

"""

from typing import Sequence, Union

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "dd2fdf3ed0cd"
down_revision: Union[str, Sequence[str], None] = "9928971d196b"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute(
        """
        ALTER TABLE readings SET (
            timescaledb.enable_columnstore = true,
            timescaledb.segmentby = 'sensor_id',
            timescaledb.orderby = 'ts DESC'
        )
        """
    )
    # Both policies run as background jobs (compression every 12 h, retention
    # daily). Existing old chunks are handled by their first runs.
    op.execute(
        "CALL add_columnstore_policy('readings', after => INTERVAL '14 days', "
        "if_not_exists => true)"
    )
    op.execute(
        "SELECT add_retention_policy('readings', drop_after => INTERVAL '1 year', "
        "if_not_exists => true)"
    )


def downgrade() -> None:
    op.execute("SELECT remove_retention_policy('readings', if_exists => true)")
    op.execute("CALL remove_columnstore_policy('readings', if_exists => true)")
    # Columnstore can only be turned off once every chunk is back in row storage.
    # (decompress_chunk is the function form; convert_to_rowstore is a procedure
    # and can't be called once per row of a SELECT.)
    op.execute(
        "SELECT decompress_chunk(c, if_compressed => true) FROM show_chunks('readings') c"
    )
    op.execute("ALTER TABLE readings SET (timescaledb.enable_columnstore = false)")

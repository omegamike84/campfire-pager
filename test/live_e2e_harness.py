"""Live multi-account E2E harness launching two real campfire-server FastAPI/uvicorn instances.

Server A ("Family Camp"): require_invite=True with seeded admin & member invite codes.
Server B ("Friends Camp"): require_invite=False (open registration).

Prints a single JSON line with server URLs & invite codes to stdout, then serves until SIGTERM/EOF.
"""

from __future__ import annotations

import asyncio
import json
import secrets
import shutil
import signal
import socket
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any
from uuid import uuid4

import uvicorn
from campfire_server.config import Settings
from campfire_server.db import Base, Channel, Invite
from campfire_server.main import create_app
from campfire_server.security.tokens import hash_invite_code, invite_code_prefix
from sqlalchemy import Engine, create_engine, event
from sqlalchemy.orm import Session as SyncSession
from sqlalchemy.pool import StaticPool


class _AsyncSessionAdapter:
    def __init__(self, sync_session: SyncSession) -> None:
        self._s = sync_session

    def add(self, instance: object) -> None:
        self._s.add(instance)

    def add_all(self, instances: Any) -> None:
        self._s.add_all(instances)

    async def execute(self, statement: Any, *args: Any, **kwargs: Any) -> Any:
        return self._s.execute(statement, *args, **kwargs)

    async def get(self, entity: Any, ident: Any, *args: Any, **kwargs: Any) -> Any:
        return self._s.get(entity, ident, *args, **kwargs)

    async def flush(self) -> None:
        self._s.flush()

    async def commit(self) -> None:
        self._s.commit()

    async def rollback(self) -> None:
        self._s.rollback()

    async def refresh(self, instance: object) -> None:
        self._s.refresh(instance)

    async def delete(self, instance: object) -> None:
        self._s.delete(instance)

    async def close(self) -> None:
        self._s.close()


class _SqliteTestDb:
    def __init__(self) -> None:
        self.engine: Engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )

        @event.listens_for(self.engine, "connect")
        def _enable_sqlite_fks(dbapi_conn: Any, _connection_record: Any) -> None:
            cursor = dbapi_conn.cursor()
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.close()

        Base.metadata.create_all(self.engine)

    @asynccontextmanager
    async def session_factory(self):
        raw = SyncSession(bind=self.engine, expire_on_commit=False)
        try:
            yield _AsyncSessionAdapter(raw)
        finally:
            raw.close()

    def sync_session(self) -> SyncSession:
        return SyncSession(bind=self.engine, expire_on_commit=False)

    def dispose(self) -> None:
        self.engine.dispose()


def _bind_ephemeral_port() -> tuple[socket.socket, int]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    sock.listen(64)
    sock.setblocking(False)
    return sock, int(sock.getsockname()[1])


def _seed_server(db: _SqliteTestDb, *, require_invite: bool) -> dict[str, Any]:
    channel_id = uuid4()
    out: dict[str, Any] = {"channel_id": str(channel_id), "invites": {}}
    with db.sync_session() as s:
        s.add(
            Channel(
                id=channel_id,
                name="general",
                type="text",
                position=0,
                is_private=False,
                current_key_epoch=1,
            )
        )
        if require_invite:
            for key, role in [("admin", "admin"), ("member", "member")]:
                code = f"CAMP-{secrets.token_hex(4).upper()}"
                s.add(
                    Invite(
                        id=uuid4(),
                        code_hash=hash_invite_code(code),
                        code_prefix=invite_code_prefix(code),
                        grants_role=role,
                        max_uses=2,
                    )
                )
                out["invites"][key] = code
        s.commit()
    return out


async def main() -> None:
    tmp_root = Path(tempfile.mkdtemp(prefix="campfire_pager_e2e_"))
    db_a = _SqliteTestDb()
    db_b = _SqliteTestDb()
    sock_a, port_a = _bind_ephemeral_port()
    sock_b, port_b = _bind_ephemeral_port()

    try:
        seed_a = _seed_server(db_a, require_invite=True)
        seed_b = _seed_server(db_b, require_invite=False)

        uploads_a = tmp_root / "uploads_a"
        uploads_b = tmp_root / "uploads_b"
        uploads_a.mkdir(parents=True, exist_ok=True)
        uploads_b.mkdir(parents=True, exist_ok=True)

        settings_a = Settings(
            _env_file=None,
            secret_key="aa" * 32,
            dev_mode=False,
            community_name="Family Camp",
            home_domain="family.local",
            require_invite=True,
            uploads_dir=uploads_a,
        )
        settings_b = Settings(
            _env_file=None,
            secret_key="bb" * 32,
            dev_mode=False,
            community_name="Friends Camp",
            home_domain="friends.local",
            require_invite=False,
            uploads_dir=uploads_b,
        )

        app_a = create_app(settings_a, session_factory=db_a.session_factory)
        app_b = create_app(settings_b, session_factory=db_b.session_factory)

        cfg_a = uvicorn.Config(app_a, log_level="warning", lifespan="on", ws="websockets")
        cfg_b = uvicorn.Config(app_b, log_level="warning", lifespan="on", ws="websockets")
        srv_a = uvicorn.Server(cfg_a)
        srv_b = uvicorn.Server(cfg_b)
        srv_a.install_signal_handlers = lambda: None  # type: ignore[method-assign]
        srv_b.install_signal_handlers = lambda: None  # type: ignore[method-assign]

        task_a = asyncio.create_task(srv_a.serve(sockets=[sock_a]))
        task_b = asyncio.create_task(srv_b.serve(sockets=[sock_b]))

        for _ in range(100):
            if srv_a.started and srv_b.started:
                break
            await asyncio.sleep(0.05)

        stop_event = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, stop_event.set)

        print(
            json.dumps(
                {
                    "family": {
                        "url": f"http://127.0.0.1:{port_a}",
                        "channel_id": seed_a["channel_id"],
                        "admin_invite": seed_a["invites"]["admin"],
                        "member_invite": seed_a["invites"]["member"],
                    },
                    "friends": {
                        "url": f"http://127.0.0.1:{port_b}",
                        "channel_id": seed_b["channel_id"],
                    },
                }
            ),
            flush=True,
        )

        await stop_event.wait()
        srv_a.should_exit = True
        srv_b.should_exit = True
        await asyncio.gather(task_a, task_b, return_exceptions=True)
    finally:
        sock_a.close()
        sock_b.close()
        db_a.dispose()
        db_b.dispose()
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    asyncio.run(main())

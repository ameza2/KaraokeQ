import { useCallback, useEffect, useRef, useState } from "react";
import type { AdminRoomReport, AdminRoomSummary } from "@karaoke/shared";
import { ApiError, api, type Run } from "../../lib/adminApi.ts";
import { usePolling } from "./usePolling.ts";
import { duration } from "./format.ts";
import { RoomDetail } from "./RoomDetail.tsx";
import { Dialog } from "../../components/ui/Dialog.tsx";

const SEARCH_DELAY_MS = 250; // wait for the typing to pause before asking the server
const REFRESH_MS = 3000;

export function RoomsTab({ run }: { run: Run }) {
  const [rooms, setRooms] = useState<AdminRoomSummary[] | null>(null);
  const [total, setTotal] = useState(0); // every room, whatever the search
  const [online, setOnline] = useState(0); // singers online in every room
  const [skew, setSkew] = useState(0); // server clock minus this device's clock
  const [, setTick] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<AdminRoomSummary | null>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("length");
  const [desc, setDesc] = useState(true);
  const q = query.trim();
  const qRef = useRef(q);
  qRef.current = q;

  const load = useCallback(async () => {
    const asked = qRef.current;
    const r = await run(() => api<{ now: number; total: number; online: number; rooms: AdminRoomSummary[] }>("GET", `/rooms?q=${encodeURIComponent(asked)}`));
    if (!r || asked !== qRef.current) return; // an answer to a search that has since changed
    setSkew(r.now - Date.now());
    setTotal(r.total);
    setOnline(r.online);
    setRooms(r.rooms);
  }, [run]);
  usePolling(load, REFRESH_MS);
  // a new search is asked for once the typing pauses; the poll above keeps using the latest one
  useEffect(() => {
    const t = setTimeout(() => void load(), SEARCH_DELAY_MS);
    return () => clearTimeout(t);
  }, [q, load]);
  // running times tick every second between refreshes
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);

  const now = Date.now() + skew;
  const visible = [...(rooms ?? [])].sort((a, b) => (SORTS[sort].value(a) - SORTS[sort].value(b)) * (desc ? -1 : 1) || a.code.localeCompare(b.code));

  return (
    <section className="admin-panel">
      <div className="admin-head">
        <div>
          <h2>Rooms</h2>
          <p className="muted small">{rooms ? `${total} room${total === 1 ? "" : "s"} · ${online} singer${online === 1 ? "" : "s"} online` : "Loading…"}</p>
        </div>
        <button
          className="btn primary small"
          onClick={async () => {
            const r = await run(() => api<{ room: AdminRoomReport }>("POST", "/rooms"));
            if (r) {
              setOpen(r.room.code);
              await load();
            }
          }}
        >
          + Add room
        </button>
      </div>

      {total > 0 && (
        <div className="room-tools">
          <input
            className="input"
            type="search"
            placeholder="Find a room: code, person or song"
            aria-label="Find a room"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <label className="muted small">
            Sort by
            <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
              {(Object.keys(SORTS) as SortKey[]).map((k) => (
                <option key={k} value={k}>
                  {SORTS[k].label}
                </option>
              ))}
            </select>
          </label>
          <button className="btn small" onClick={() => setDesc((d) => !d)} aria-label={desc ? "Sorted high to low. Switch to low to high" : "Sorted low to high. Switch to high to low"}>
            {desc ? SORTS[sort].high : SORTS[sort].low} {desc ? "↓" : "↑"}
          </button>
        </div>
      )}

      {rooms && total === 0 && <p className="muted center pad">No rooms right now. Add one, or start a party from the home page.</p>}
      {rooms && total > 0 && visible.length === 0 && <p className="muted center pad">No rooms match "{q}".</p>}
      {q && visible.length > 0 && (
        <p className="muted small">
          Showing {visible.length} of {total} rooms
        </p>
      )}

      <ul className="admin-rooms">
        {visible.map((r) => (
          <li key={r.id} className={`admin-room ${open === r.code ? "open" : ""}`}>
            <button className="admin-room-head" aria-expanded={open === r.code} onClick={() => setOpen(open === r.code ? null : r.code)}>
              <span className="admin-room-code">{r.code}</span>
              <span className="admin-room-meta">
                <span>
                  <b>{duration(now - r.createdAt)}</b> running
                </span>
                <span className="muted small">
                  Host: {r.hostName ?? "nobody"} · {r.singersOnline} of {r.singers} online · {r.queueLength} queued · {r.screenConnected ? "screen on" : "no screen"}
                </span>
              </span>
              <span className="admin-chevron" aria-hidden="true">
                {open === r.code ? "▾" : "▸"}
              </span>
            </button>
            {open === r.code && <OpenRoom code={r.code} now={now} run={run} onChanged={load} onDelete={() => setConfirmDelete(r)} />}
          </li>
        ))}
      </ul>

      {confirmDelete && (
        <Dialog onClose={() => setConfirmDelete(null)}>
          <h2>Delete room {confirmDelete.code}?</h2>
          <p className="muted small">
            Everyone in it is disconnected and its queue is lost ({confirmDelete.queueLength} queued, {confirmDelete.singersOnline} connected). The play log and room log files are kept.
          </p>
          <div className="dialog-actions">
            <button className="btn" onClick={() => setConfirmDelete(null)}>
              Cancel
            </button>
            <button
              className="btn danger"
              onClick={async () => {
                const code = confirmDelete.code;
                setConfirmDelete(null);
                await run(() => api("DELETE", `/rooms/${code}`), `Room ${code} deleted`);
                await load();
              }}
            >
              Delete room
            </button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

/** The open row: the room in full, fetched when the row opens and refreshed with the list. */
function OpenRoom({ code, now, run, onChanged, onDelete }: { code: string; now: number; run: Run; onChanged: () => Promise<void>; onDelete: () => void }) {
  const [room, setRoom] = useState<AdminRoomReport | null>(null);
  const load = useCallback(async () => {
    // a room that closed meanwhile is not an error here: the list drops its row on its next refresh
    const r = await run(() =>
      api<{ room: AdminRoomReport }>("GET", `/rooms/${code}`).catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 404) return undefined;
        throw e;
      }),
    );
    if (r) setRoom(r.room);
  }, [code, run]);
  usePolling(load, REFRESH_MS);
  if (!room) return <p className="muted small pad">Loading…</p>;
  return (
    <RoomDetail
      room={room}
      now={now}
      run={run}
      onChanged={async () => {
        await Promise.all([load(), onChanged()]);
      }}
      onDelete={onDelete}
    />
  );
}

type SortKey = "length" | "singers" | "online";

const SORTS: Record<SortKey, { label: string; value: (r: AdminRoomSummary) => number; high: string; low: string }> = {
  // an older room has run longer, so "longest first" is the smallest createdAt
  length: { label: "Session length", value: (r) => -r.createdAt, high: "Longest first", low: "Shortest first" },
  singers: { label: "Singers", value: (r) => r.singers, high: "Most first", low: "Fewest first" },
  online: { label: "Singers online", value: (r) => r.singersOnline, high: "Most first", low: "Fewest first" },
};

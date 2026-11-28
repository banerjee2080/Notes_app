import { useEffect, useRef, useState } from "react";
import * as Y from "yjs";
import { HocuspocusProvider } from "@hocuspocus/provider";
import api from "../lib/axios";
import { errorBody, errorStatus } from "../lib/errors";
import { localDB } from "../lib/db";
import {
  decryptBytes,
  encryptBytes,
  encryptPreview,
  toB64,
  randomBytes,
  unwrapLegacyNoteKey,
  type EncBlob,
  type WrappedNoteKey,
} from "../lib/crypto";
import { encryptDoc, previewOf } from "../lib/encryptedNotes";
import { useVaultStore } from "../stores/useVaultStore";
import { COLLAB_URL, type CollabSession, type CollabStatus } from "./useCollabNote";
import type { NoteRole } from "../types/notes";

// Live editing of an end-to-end encrypted note. Only its owner can open one:
// the key is derived from their identity key (unlocked with the PIN) and the
// note id, so there is no key to fetch, store or share.
//
// The server can't read or merge Yjs updates, so this hook does what
// Hocuspocus normally does on the server:
//   ydoc    - the real document the editor is bound to (plaintext, memory only)
//   shadow  - what the server is known to have (snapshot + numbered updates)
// Local edits are queued, merged, encrypted with the note key and sent as
// stateless messages on the "enc:<id>" channel. The server numbers them
// (seq), stores them and rebroadcasts them; every device of the owner, the
// sender included, decrypts and applies them. After a reconnect the client re-sends
// "everything in ydoc the shadow doesn't have", which covers offline edits
// and anything lost in flight. Yjs merges are idempotent, so duplicates
// are harmless.

export type KeyState = "loading" | "need-vault" | "no-key" | "ready";

interface EncState {
  role: NoteRole;
  keyVersion: number;
  seq: number;
  snapshot: (EncBlob & { upto: number }) | null;
  snapshotUpto: number;
  updates: (EncBlob & { seq: number })[];
  /** Old scheme only: this user's wrapped copy of a random note key. */
  legacyKey: WrappedNoteKey | null;
  shared: boolean;
}

type Message =
  | { t: "u"; seq: number; v: number; iv: string; ct: string; cid?: string }
  | { t: "stale" | "rekeyed"; cid?: string }
  | { t: "error"; cid?: string; message?: string };

const REMOTE = "remote"; // Yjs transaction origin for updates from the server
const LOCAL_CACHE = "local-cache";
const COMPACT_EVERY = 100; // fold updates into a new snapshot this often
const PUSH_DELAY_MS = 150;
const SAVE_DELAY_MS = 1000;
const PREVIEW_DELAY_MS = 2000;
const RETRY_MS = 5000;
const HIDDEN_DISCONNECT_MS = 60_000;

// TS 5.7+ wants ArrayBuffer-backed arrays for WebCrypto; Yjs returns ArrayBufferLike.
const own = (u: Uint8Array) => new Uint8Array(u);

interface Options {
  enabled: boolean;
  /** The server says this note isn't encrypted (anymore): re-open it as a normal one. */
  onDecrypted?: () => void;
}

export function useEncryptedNote(noteId: string, { enabled, onDecrypted }: Options) {
  const privateKey = useVaultStore((s) => s.privateKey);
  const [session, setSession] = useState<CollabSession | null>(null);
  const [status, setStatus] = useState<CollabStatus>("connecting");
  const [seeded, setSeeded] = useState(false);
  const [role, setRole] = useState<NoteRole | null>(null);
  const [accessLost, setAccessLost] = useState(false);
  const [keyState, setKeyState] = useState<KeyState>("loading");
  // A note from the old scheme that is shared: it can't stay encrypted, and
  // the page removes the encryption (see NotePage).
  const [legacyShared, setLegacyShared] = useState(false);
  const releaseRef = useRef<(() => Promise<void>) | null>(null);
  const onDecryptedRef = useRef(onDecrypted);
  useEffect(() => {
    onDecryptedRef.current = onDecrypted;
  });

  useEffect(() => {
    if (!enabled || !noteId) return;
    if (!privateKey) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reflects the external vault state
      setKeyState("need-vault");
      return;
    }

    let destroyed = false;
    let gone = false; // the encryption was removed: nothing more to send or save
    // This user's key for the note. Right for the owner; anyone else's fails
    // to decrypt and ends in "no-key".
    const ownerKey = useVaultStore.getState().noteKey(noteId);
    const ydoc = new Y.Doc();
    let shadow = new Y.Doc();
    let key: CryptoKey | null = null;
    let legacy = false; // `key` is an old random note key, not ownerKey
    let version = 0;
    let myRole: NoteRole | null = null;
    let contiguous = 0; // every seq <= this has been applied
    const aheadOfContiguous = new Set<number>();
    let snapshotUpto = 0;
    let outbox: Uint8Array[] = [];
    let connected = false;
    let caughtUp = false;
    let maintained = false;
    const waiting: string[] = []; // messages that arrived before the first load
    const myCids = new Set<string>();
    let pushTimer: number | undefined;
    let saveTimer: number | undefined;
    let previewTimer: number | undefined;
    let retryTimer: number | undefined;
    let hiddenTimer: number | undefined;

    // Everything that touches key/version/shadow runs one at a time, in order.
    let chain: Promise<unknown> = Promise.resolve();
    const serial = (fn: () => Promise<unknown>) => {
      chain = chain.then(() => (destroyed ? undefined : fn())).catch((e) => {
        console.error("Encrypted note:", e);
      });
      return chain;
    };

    const adoptKey = (k: CryptoKey, v: number) => {
      key = k;
      version = v;
    };

    const restartShadow = () => {
      shadow = new Y.Doc();
      contiguous = 0;
      aheadOfContiguous.clear();
    };

    const release = async () => {
      gone = true;
      window.clearTimeout(saveTimer);
      await localDB.encDocs.delete(noteId).catch(() => {});
    };

    const markSeq = (seq: number) => {
      if (seq <= contiguous) return;
      aheadOfContiguous.add(seq);
      while (aheadOfContiguous.has(contiguous + 1)) {
        contiguous++;
        aheadOfContiguous.delete(contiguous);
      }
    };

    const applyRemote = (update: Uint8Array) => {
      Y.applyUpdate(ydoc, update, REMOTE);
      Y.applyUpdate(shadow, update, REMOTE);
    };

    // ---- offline copy (encrypted) ----
    const saveLocal = async () => {
      if (!key || gone) return;
      const blob = await encryptBytes(key, own(Y.encodeStateAsUpdate(ydoc)), noteId, version, "snapshot");
      await localDB.encDocs.put({ id: noteId, ...blob });
    };

    const loadLocal = async () => {
      const [cache, k] = await Promise.all([localDB.encDocs.get(noteId), ownerKey]);
      if (!cache || !k || destroyed || key) return;
      try {
        Y.applyUpdate(ydoc, await decryptBytes(k, cache, noteId, "snapshot"), LOCAL_CACHE);
      } catch {
        return; // saved under another key (old scheme, or the PIN was reset)
      }
      adoptKey(k, cache.v);
      setKeyState("ready");
      setSeeded(true);
    };

    // ---- the key for the server's current version ----
    const establishKey = async (data: EncState): Promise<boolean> => {
      let k: CryptoKey | null = null;
      if (data.legacyKey) {
        k = await unwrapLegacyNoteKey(data.legacyKey, privateKey, noteId).catch(() => null);
      }
      legacy = !!k;
      k ??= await ownerKey;
      if (k && data.snapshot) {
        // Wrong key (not the owner, or the PIN was reset since): AES-GCM refuses.
        const fits = await decryptBytes(k, data.snapshot, noteId, "snapshot").then(
          () => true,
          () => false,
        );
        if (!fits) k = null;
      }
      if (!k) {
        setKeyState("no-key");
        return false;
      }
      adoptKey(k, data.keyVersion);
      setKeyState("ready");
      return true;
    };

    // ---- catch up with the server ----
    const loadFromServer = async (since: number): Promise<void> => {
      if (gone) return;
      let data: EncState;
      try {
        ({ data } = await api.get<EncState>(`/notes/${noteId}/enc`, { params: { since } }));
      } catch (e) {
        if (errorBody<{ code?: string }>(e)?.code !== "NOT_ENCRYPTED") throw e;
        // The encryption was removed on another device.
        await release();
        if (!destroyed) onDecryptedRef.current?.();
        return;
      }
      if (destroyed) return;
      myRole = data.role;
      setRole(data.role);
      setAccessLost(false);

      if (!key || data.keyVersion !== version) {
        if (since > 0) {
          // New key = brand new snapshot + update log. Start the shadow over.
          restartShadow();
          return loadFromServer(0);
        }
        if (!(await establishKey(data))) return;
      }

      if (data.snapshot) {
        applyRemote(await decryptBytes(key!, data.snapshot, noteId, "snapshot"));
        markSeqUpTo(data.snapshot.upto);
      }
      snapshotUpto = data.snapshotUpto;
      for (const u of data.updates) {
        try {
          applyRemote(await decryptBytes(key!, u, noteId, "update"));
        } catch (e) {
          console.warn(`Skipping update ${u.seq}: could not decrypt`, e);
        }
        markSeq(u.seq);
      }
      setSeeded(true);
      scheduleSave();

      // A note from the old scheme: the owner's browser moves it on. Unshared
      // notes go to the owner's key; shared ones can't stay encrypted at all.
      if (legacy && !maintained && data.role === "owner") {
        maintained = true;
        if (data.shared) setLegacyShared(true);
        else void serial(migrate);
      }
    };

    const markSeqUpTo = (upto: number) => {
      if (upto > contiguous) contiguous = upto;
      for (const s of aheadOfContiguous) if (s <= contiguous) aheadOfContiguous.delete(s);
      while (aheadOfContiguous.has(contiguous + 1)) {
        contiguous++;
        aheadOfContiguous.delete(contiguous);
      }
    };

    const catchUp = () =>
      serial(async () => {
        try {
          await loadFromServer(contiguous);
        } catch (e) {
          const s = errorStatus(e);
          if (s === 403 || s === 404) setAccessLost(true);
          throw e;
        }
        caughtUp = true;
        while (waiting.length) await handleMessage(waiting.shift()!);
        resendMissing();
      });

    // ---- sending ----
    // After (re)connecting: everything ydoc has that the server doesn't.
    const resendMissing = () => {
      if (!key || myRole === "viewer") return;
      outbox = [Y.encodeStateAsUpdate(ydoc, Y.encodeStateVector(shadow))];
      void serial(flush);
    };

    const flush = async () => {
      if (gone || !connected || !caughtUp || !key || myRole === "viewer" || outbox.length === 0) return;
      const update = Y.mergeUpdates(outbox);
      outbox = [];
      const blob = await encryptBytes(key, own(update), noteId, version, "update");
      const cid = toB64(randomBytes(9));
      myCids.add(cid);
      provider.sendStateless(JSON.stringify({ t: "push", cid, ...blob }));
    };

    const compact = async () => {
      if (gone || !key || myRole === "viewer") return;
      const upto = contiguous;
      if (upto - snapshotUpto < COMPACT_EVERY) return;
      const blob = await encryptBytes(key, own(Y.encodeStateAsUpdate(shadow)), noteId, version, "snapshot");
      await api.put(`/notes/${noteId}/enc/snapshot`, { ...blob, upto });
      snapshotUpto = upto;
    };

    // ---- receiving ----
    const handleMessage = async (raw: string) => {
      let msg: Message;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.t === "u") {
        if (!key || msg.v !== version) return; // other key: a catch-up follows
        try {
          applyRemote(await decryptBytes(key, msg, noteId, "update"));
        } catch (e) {
          console.warn("Could not decrypt an update", e);
        }
        markSeq(msg.seq);
        scheduleSave();
        if (msg.cid && myCids.delete(msg.cid) && msg.seq - snapshotUpto >= COMPACT_EVERY) {
          await compact().catch((e) => console.warn("Compaction failed", e));
        }
      } else if (msg.t === "stale" || msg.t === "rekeyed") {
        // The key changed under us. Re-read it; our unsent edits go out again.
        await loadFromServer(contiguous);
        resendMissing();
      } else if (msg.t === "error") {
        console.warn("Collab server refused an update:", msg.message);
      }
    };

    const onStateless = (raw: string) => {
      if (!caughtUp) waiting.push(raw);
      else void serial(() => handleMessage(raw));
    };

    // ---- local edits ----
    const scheduleSave = () => {
      window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => void serial(saveLocal), SAVE_DELAY_MS);
    };

    const savePreview = async () => {
      if (gone || !key || myRole === "viewer") return;
      const blob = await encryptPreview(key, previewOf(ydoc), noteId, version);
      await localDB.notes.update(noteId, { enc_preview: blob, updated_at: new Date().toISOString() });
      await api.put(`/notes/${noteId}/enc/preview`, blob).catch(() => {}); // offline: next edit retries
    };

    const onLocalUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE || origin === LOCAL_CACHE) return;
      outbox.push(update);
      window.clearTimeout(pushTimer);
      pushTimer = window.setTimeout(() => void serial(flush), PUSH_DELAY_MS);
      scheduleSave();
      window.clearTimeout(previewTimer);
      previewTimer = window.setTimeout(() => void serial(savePreview), PREVIEW_DELAY_MS);
    };
    ydoc.on("update", onLocalUpdate);

    // ---- old scheme → the owner's key ----
    const migrate = async () => {
      const k = await ownerKey;
      if (!key || !k || !legacy || gone) return;
      const v = version + 1;
      await api.post(`/notes/${noteId}/enc/migrate`, {
        fromVersion: version,
        ...(await encryptDoc(k, ydoc, noteId, v)),
      });
      legacy = false;
      adoptKey(k, v);
      restartShadow();
      await loadFromServer(0); // our own new snapshot
      if (connected) provider.sendStateless(JSON.stringify({ t: "rekeyed" }));
      scheduleSave();
    };

    // The page removed the encryption: tell this user's other devices, and
    // drop the encrypted offline copy.
    releaseRef.current = async () => {
      if (connected) provider.sendStateless(JSON.stringify({ t: "rekeyed" }));
      await release();
    };

    // ---- the relay connection ----
    // The provider's own Y.Doc stays empty forever: the real one never
    // touches the socket in plaintext.
    const provider = new HocuspocusProvider({
      url: COLLAB_URL,
      name: `enc:${noteId}`,
      document: new Y.Doc(),
      token: async () => {
        try {
          const res = await api.get<{ token: string; role: NoteRole }>(`/notes/${noteId}/collab-token`);
          return res.data.token;
        } catch (e) {
          const s = errorStatus(e);
          if (s === 403 || s === 404) setAccessLost(true);
          throw e;
        }
      },
      onStatus: ({ status }) => {
        connected = status === "connected";
        if (!connected) caughtUp = false;
        setStatus(status as CollabStatus);
      },
      onSynced: () => void catchUp(),
      onStateless: ({ payload }) => onStateless(payload),
      onAuthenticationFailed: () => {
        window.clearTimeout(retryTimer);
        retryTimer = window.setTimeout(() => {
          if (destroyed || document.hidden) return;
          provider.disconnect();
          provider.connect();
        }, RETRY_MS);
      },
    });

    const onVisibilityChange = () => {
      window.clearTimeout(hiddenTimer);
      if (document.hidden) {
        hiddenTimer = window.setTimeout(() => provider.disconnect(), HIDDEN_DISCONNECT_MS);
      } else {
        provider.connect();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    // Offline copy first (instant, works without a network), then the server
    // over REST. Once the socket is up, onSynced catches up again for
    // anything sent in between; pushing waits for the socket (flush checks).
    void serial(loadLocal);
    void catchUp();

    setSession({ ydoc, provider: null });

    return () => {
      destroyed = true;
      releaseRef.current = null;
      [pushTimer, saveTimer, previewTimer, retryTimer, hiddenTimer].forEach((t) => window.clearTimeout(t));
      document.removeEventListener("visibilitychange", onVisibilityChange);
      ydoc.off("update", onLocalUpdate);
      // Last unsent edits: encrypt + send, save the offline copy, then close.
      const pending = outbox.length && key && connected && myRole !== "viewer";
      const lastKey = gone ? null : key;
      const finish = async () => {
        if (pending && lastKey) {
          const blob = await encryptBytes(lastKey, own(Y.mergeUpdates(outbox)), noteId, version, "update");
          provider.sendStateless(JSON.stringify({ t: "push", cid: toB64(randomBytes(9)), ...blob }));
        }
        if (lastKey) {
          const blob = await encryptBytes(lastKey, own(Y.encodeStateAsUpdate(ydoc)), noteId, version, "snapshot");
          await localDB.encDocs.put({ id: noteId, ...blob });
        }
      };
      finish()
        .catch((e) => console.error("Encrypted note: final save failed", e))
        .finally(() => {
          provider.destroy();
          ydoc.destroy();
          shadow.destroy();
        });
      setSession(null);
      setSeeded(false);
      setRole(null);
      setAccessLost(false);
      setStatus("connecting");
      setKeyState("loading");
      setLegacyShared(false);
    };
  }, [noteId, enabled, privateKey]);

  return {
    session,
    status,
    seeded,
    role,
    accessLost,
    keyState,
    legacyShared,
    /** Call once the encryption has been removed on the server. */
    release: () => releaseRef.current?.() ?? Promise.resolve(),
  };
}

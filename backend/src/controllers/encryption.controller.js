// REST side of end-to-end encrypted notes. Everything here moves ciphertext
// around; nothing here can read a note. The live part (pushing/relaying
// encrypted Yjs updates) is in backend/collab.js.
//
// Only the owner can encrypt a note, and only while it isn't shared: the key
// is derived in the browser from the owner's own identity key, so there is
// nothing to hand to anyone else. To share an encrypted note the owner
// removes the encryption first (disableEncryption).
import * as Y from "yjs";
import { TiptapTransformer } from "@hocuspocus/transformer";
import { generateHTML } from "@tiptap/html";
import Note from "../models/note.model.js";
import NoteUpdate from "../models/noteUpdate.model.js";
import { getNoteRole } from "../collab/noteAccess.js";
import { editorExtensions } from "../collab/extensions.js";
import { isB64 } from "../lib/vaultSecrets.js";
import { sanitizeHtml } from "../lib/sanitize.js";

const SNAPSHOT_MAX = 12_000_000; // base64 chars; stays under MongoDB's 16 MB document cap
const PREVIEW_MAX = 20_000;

const isValidNoteId = (id) => typeof id === "string" && id.length > 0 && id.length <= 64;

const validBlob = (b, max) => !!b && isB64(b.iv, 16, 16) && isB64(b.ct, 16, max);

const isShared = (note) => note.collaborators.length > 0 || note.link_access === "anyone";

// Atomic "still not shared" condition for the writes that depend on it.
const NOT_SHARED = { collaborators: { $size: 0 }, link_access: { $ne: "anyone" } };

// Loads the note and the caller's role, or answers 400/404 and returns null.
const loadForMember = async (req, res, fields) => {
  if (!isValidNoteId(req.params.id)) {
    res.status(400).json({ message: "Invalid note id" });
    return null;
  }
  const note = await Note.findById(req.params.id)
    .select(`user_id collaborators link_access is_deleted is_encrypted ${fields}`)
    .lean();
  const role = getNoteRole(note, req.user._id);
  if (!role || note.is_deleted) {
    res.status(404).json({ message: "Note not found" });
    return null;
  }
  return { note, role };
};

const denyUnless = (res, ok, message) => {
  if (!ok) res.status(403).json({ message });
  return !ok;
};

// The client reads this code and re-opens the note as a normal one.
const notEncrypted = (res) =>
  res.status(409).json({ code: "NOT_ENCRYPTED", message: "Note is not encrypted" });

// GET /api/notes/:id/enc?since=N
// Everything needed to rebuild the note: the snapshot (if the caller is
// behind it) and the updates after it.
export const getEncState = async (req, res) => {
  try {
    const loaded = await loadForMember(req, res, "key_version enc_seq enc_keys +enc_snapshot");
    if (!loaded) return;
    const { note, role } = loaded;
    if (!note.is_encrypted) return notEncrypted(res);

    const since = Math.max(0, Number.parseInt(req.query.since, 10) || 0);
    const snap = note.enc_snapshot;
    const sendSnapshot = !!snap && (since === 0 || since < snap.upto);
    const from = sendSnapshot ? snap.upto : since;
    const updates = await NoteUpdate.find({
      note: note._id,
      seq: { $gt: from },
      v: note.key_version,
    })
      .sort({ seq: 1 })
      .select("-_id seq v iv ct")
      .lean();

    // Notes encrypted before keys were derived from the owner's identity key
    // still have a random note key, wrapped per member. The owner's browser
    // moves such a note to the new scheme the next time it opens it.
    const me = String(req.user._id);
    const legacy = (note.enc_keys ?? []).find(
      (k) => String(k.user) === me && k.v === note.key_version,
    );

    res.status(200).json({
      role,
      keyVersion: note.key_version,
      seq: note.enc_seq,
      snapshot: sendSnapshot ? { v: snap.v, iv: snap.iv, ct: snap.ct, upto: snap.upto } : null,
      snapshotUpto: snap?.upto ?? 0,
      updates,
      legacyKey: legacy ? { v: legacy.v, epk: legacy.epk, iv: legacy.iv, ct: legacy.ct } : null,
      shared: isShared(note),
    });
  } catch (error) {
    console.error("Get encrypted state error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// POST /api/notes/:id/enc/enable  body: { snapshot, preview }
// Turns a normal note into an encrypted one. The browser already encrypted
// the current content; the server drops every plaintext copy it holds.
export const enableEncryption = async (req, res) => {
  const { snapshot, preview } = req.body ?? {};
  try {
    const loaded = await loadForMember(req, res, "");
    if (!loaded) return;
    const { note, role } = loaded;
    if (denyUnless(res, role === "owner", "Only the owner can encrypt this note")) return;
    if (note.is_encrypted) return res.status(409).json({ message: "Already encrypted" });
    if (isShared(note)) {
      return res.status(409).json({ message: "Shared notes can't be encrypted" });
    }
    if (!validBlob(snapshot, SNAPSHOT_MAX) || !validBlob(preview, PREVIEW_MAX)) {
      return res.status(400).json({ message: "Invalid encrypted data" });
    }
    const result = await Note.updateOne(
      { _id: note._id, is_encrypted: { $ne: true }, ...NOT_SHARED },
      {
        $set: {
          is_encrypted: true,
          is_collaborative: true, // /sync and /upsert then only accept delete/restore
          key_version: 1,
          enc_seq: 0,
          enc_snapshot: { v: 1, iv: snapshot.iv, ct: snapshot.ct, upto: 0 },
          enc_preview: { v: 1, iv: preview.iv, ct: preview.ct },
          enc_keys: [],
          title: "",
          content: "",
          updated_at: new Date(),
        },
        $unset: { ydoc: 1 },
      },
    );
    if (result.modifiedCount === 0) {
      return res.status(409).json({ message: "The note changed meanwhile - reload and try again" });
    }
    await NoteUpdate.deleteMany({ note: note._id });
    res.status(200).json({ keyVersion: 1 });
  } catch (error) {
    console.error("Enable encryption error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// POST /api/notes/:id/enc/disable  body: { state }
// Removes the encryption: the owner's browser sends the decrypted Yjs state
// (base64) and the note goes back to the normal collaboration server, which
// is what backend/collab.js would have stored for it. Needed before sharing.
export const disableEncryption = async (req, res) => {
  const { state } = req.body ?? {};
  try {
    const loaded = await loadForMember(req, res, "");
    if (!loaded) return;
    const { note, role } = loaded;
    if (denyUnless(res, role === "owner", "Only the owner can remove the encryption")) return;
    if (!note.is_encrypted) return notEncrypted(res);
    if (!isB64(state, 4, SNAPSHOT_MAX)) {
      return res.status(400).json({ message: "Invalid note data" });
    }
    const ydoc = Buffer.from(state, "base64");
    let title, html;
    try {
      // Same title + HTML copy the collab server keeps (saveDocument there).
      const doc = new Y.Doc();
      Y.applyUpdate(doc, new Uint8Array(ydoc));
      title = String(doc.getMap("meta").get("title") ?? "").slice(0, 300);
      html = await sanitizeHtml(generateHTML(TiptapTransformer.fromYdoc(doc, "default"), editorExtensions));
    } catch {
      return res.status(400).json({ message: "Invalid note data" });
    }
    const result = await Note.updateOne(
      { _id: note._id, is_encrypted: true },
      {
        $set: {
          is_encrypted: false,
          key_version: 0,
          enc_seq: 0,
          enc_keys: [],
          ydoc,
          title,
          content: html,
          updated_at: new Date(),
        },
        $unset: { enc_snapshot: 1, enc_preview: 1 },
      },
    );
    if (result.modifiedCount === 0) return notEncrypted(res);
    await NoteUpdate.deleteMany({ note: note._id });
    res.status(200).json({ ok: true });
  } catch (error) {
    console.error("Disable encryption error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// POST /api/notes/:id/enc/migrate  body: { fromVersion, snapshot, preview }
// Moves a note from the old scheme (random note key wrapped per member) to
// the owner's derived key: the owner's browser re-encrypted the content, and
// the wrapped keys are dropped. Shared notes take disableEncryption instead.
export const migrateEncryption = async (req, res) => {
  const { fromVersion, snapshot, preview } = req.body ?? {};
  try {
    const loaded = await loadForMember(req, res, "key_version enc_seq");
    if (!loaded) return;
    const { note, role } = loaded;
    if (denyUnless(res, role === "owner", "Only the owner can do this")) return;
    if (!note.is_encrypted) return notEncrypted(res);
    if (isShared(note)) {
      return res.status(409).json({ message: "Shared notes can't be encrypted" });
    }
    if (fromVersion !== note.key_version) {
      return res.status(409).json({ message: "The key changed meanwhile - reload" });
    }
    if (!validBlob(snapshot, SNAPSHOT_MAX) || !validBlob(preview, PREVIEW_MAX)) {
      return res.status(400).json({ message: "Invalid encrypted data" });
    }
    const v = fromVersion + 1;
    const result = await Note.updateOne(
      { _id: note._id, is_encrypted: true, key_version: fromVersion, ...NOT_SHARED },
      {
        $set: {
          key_version: v,
          enc_snapshot: { v, iv: snapshot.iv, ct: snapshot.ct, upto: note.enc_seq },
          enc_preview: { v, iv: preview.iv, ct: preview.ct },
          enc_keys: [],
          updated_at: new Date(),
        },
      },
    );
    if (result.modifiedCount === 0) {
      return res.status(409).json({ message: "The key changed meanwhile - reload" });
    }
    // Old-key updates are inside the new snapshot (or get re-sent by the
    // owner's other devices, which notice the key change).
    await NoteUpdate.deleteMany({ note: note._id, v: { $lt: v } });
    res.status(200).json({ keyVersion: v });
  } catch (error) {
    console.error("Migrate encryption error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// PUT /api/notes/:id/enc/snapshot  body: { v, iv, ct, upto }
// Compaction: a client folds snapshot + updates (<= upto) into one blob.
export const saveSnapshot = async (req, res) => {
  const { v, iv, ct, upto } = req.body ?? {};
  try {
    const loaded = await loadForMember(req, res, "");
    if (!loaded) return;
    if (denyUnless(res, loaded.role !== "viewer", "Viewers can't change this note")) return;
    if (!Number.isInteger(v) || !Number.isInteger(upto) || upto < 1 || !validBlob({ iv, ct }, SNAPSHOT_MAX)) {
      return res.status(400).json({ message: "Invalid snapshot" });
    }
    const result = await Note.updateOne(
      {
        _id: loaded.note._id,
        is_encrypted: true,
        key_version: v,
        enc_seq: { $gte: upto },
        $or: [{ enc_snapshot: null }, { "enc_snapshot.upto": { $lt: upto } }],
      },
      { $set: { enc_snapshot: { v, iv, ct, upto } } },
    );
    if (result.modifiedCount === 0) return res.status(200).json({ saved: false });
    await NoteUpdate.deleteMany({ note: loaded.note._id, seq: { $lte: upto } });
    res.status(200).json({ saved: true });
  } catch (error) {
    console.error("Save snapshot error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

// PUT /api/notes/:id/enc/preview  body: { v, iv, ct }
export const savePreview = async (req, res) => {
  const { v, iv, ct } = req.body ?? {};
  try {
    const loaded = await loadForMember(req, res, "");
    if (!loaded) return;
    if (denyUnless(res, loaded.role !== "viewer", "Viewers can't change this note")) return;
    if (!Number.isInteger(v) || !validBlob({ iv, ct }, PREVIEW_MAX)) {
      return res.status(400).json({ message: "Invalid preview" });
    }
    // updated_at moves so the owner's other devices pick up the new title.
    await Note.updateOne(
      { _id: loaded.note._id, is_encrypted: true, key_version: v },
      { $set: { enc_preview: { v, iv, ct }, updated_at: new Date() } },
    );
    res.status(200).json({ ok: true });
  } catch (error) {
    console.error("Save preview error:", error);
    res.status(500).json({ message: "Server Error" });
  }
};

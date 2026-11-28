// Turning end-to-end encryption on and off for a note. Only the owner can,
// and only while the note isn't shared: the key comes from the owner's own
// identity key (useVaultStore.noteKey), so nobody else could open the note.
import * as Y from "yjs";
import api from "./axios";
import { encryptBytes, encryptPreview, toB64, type NotePreview } from "./crypto";

/** Title + the first few hundred characters of text, for note lists. */
export const previewOf = (ydoc: Y.Doc): NotePreview => {
  const title = String(ydoc.getMap("meta").get("title") ?? "");
  const text = ydoc
    .getXmlFragment("default")
    .toString()
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
  return { title, text };
};

/** The whole document and its preview, encrypted: what the server stores. */
export const encryptDoc = async (key: CryptoKey, ydoc: Y.Doc, noteId: string, v: number) => {
  const [snapshot, preview] = await Promise.all([
    encryptBytes(key, new Uint8Array(Y.encodeStateAsUpdate(ydoc)), noteId, v, "snapshot"),
    encryptPreview(key, previewOf(ydoc), noteId, v),
  ]);
  return { snapshot, preview };
};

/**
 * Turns a plaintext note into an encrypted one. `ydoc` is the live,
 * fully-loaded plaintext document; the server replaces every readable copy
 * it holds with this ciphertext.
 */
export const enableEncryption = async (noteId: string, ydoc: Y.Doc, key: CryptoKey) => {
  await api.post(`/notes/${noteId}/enc/enable`, await encryptDoc(key, ydoc, noteId, 1));
};

/**
 * Removes the encryption: hands the decrypted document back to the server,
 * which stores it like any other note. `ydoc` is the live decrypted document.
 */
export const disableEncryption = async (noteId: string, ydoc: Y.Doc) => {
  await api.post(`/notes/${noteId}/enc/disable`, { state: toB64(Y.encodeStateAsUpdate(ydoc)) });
};

// The note record exactly as it lives in IndexedDB and travels to the server.

import type { EncBlob } from "../lib/crypto";

export type SyncStatus = "synced" | "pending_update";

/** What the current user may do with a note. Admins can do everything the
 * owner can except delete it. */
export type NoteRole = "owner" | "admin" | "editor" | "viewer";

export interface Note {
  id: string;
  user_id: string;
  title: string;
  content: string;
  updated_at: string;
  is_deleted: boolean;
  sync_status: SyncStatus;
  createdAt?: string;
  created_at?: string;
  /** Sent by /sync; older local rows don't have it. */
  role?: NoteRole;
  /** Users the note is shared with (lets shared notes show up in the list). */
  collaborator_ids?: string[];
  /** "anyone" = any signed-in user with the link can open the note. */
  link_access?: "restricted" | "anyone";
  /**
   * End-to-end encrypted: title/content are empty, the text is ciphertext
   * under a key derived from the owner's PIN-protected identity key. Only
   * unshared notes can be encrypted.
   */
  is_encrypted?: boolean;
  key_version?: number;
  /** Encrypted { title, text } for lists; readable once the PIN is entered. */
  enc_preview?: EncBlob | null;
}

/** Shared with someone, or open to anyone with the link. */
export const isSharedNote = (note: Pick<Note, "collaborator_ids" | "link_access">) =>
  !!note.collaborator_ids?.length || note.link_access === "anyone";

/** Row of the `meta` key/value table. */
export interface MetaEntry<T = unknown> {
  key: string;
  value: T;
}

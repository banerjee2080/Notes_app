import express from "express";
import {
  syncNotes,
  uploadImage,
  clearRecycleBin,
  upsertNote,
  getCollabToken,
  openNote,
  getSharing,
  shareNote,
  unshareNote,
  updateLinkSharing,
} from "../controllers/note.controller.js";
import {
  getEncState,
  enableEncryption,
  disableEncryption,
  migrateEncryption,
  saveSnapshot,
  savePreview,
} from "../controllers/encryption.controller.js";
import { ProtectedRoute } from "../middleware/auth.middleware.js";

const router = express.Router();

router.post("/sync", ProtectedRoute, syncNotes);
router.post("/uploadImage", ProtectedRoute, uploadImage);
router.delete("/clear-recycle-bin", ProtectedRoute, clearRecycleBin);
router.post("/upsert", ProtectedRoute, upsertNote);
router.get("/:id/collab-token", ProtectedRoute, getCollabToken);
router.post("/:id/open", ProtectedRoute, openNote);
router.get("/:id/sharing", ProtectedRoute, getSharing);
router.post("/:id/share", ProtectedRoute, shareNote);
router.delete("/:id/share/:userId", ProtectedRoute, unshareNote);
router.patch("/:id/link", ProtectedRoute, updateLinkSharing);

// End-to-end encryption (owner-only, unshared notes; ciphertext only)
router.get("/:id/enc", ProtectedRoute, getEncState);
router.post("/:id/enc/enable", ProtectedRoute, enableEncryption);
router.post("/:id/enc/disable", ProtectedRoute, disableEncryption);
router.post("/:id/enc/migrate", ProtectedRoute, migrateEncryption);
router.put("/:id/enc/snapshot", ProtectedRoute, saveSnapshot);
router.put("/:id/enc/preview", ProtectedRoute, savePreview);

export default router;

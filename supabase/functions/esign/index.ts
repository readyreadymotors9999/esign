import { encryptInviteToken, decryptInviteToken, tokenFromInviteUrl } from "../_shared/invite-token.ts";
import { documentPdfFilename } from "../_shared/document-name.ts";
import { signingDate, SIGNING_TIME_ZONE } from "../_shared/date.ts";
import { createClient } from "npm:@supabase/supabase-js@2.118.0";
import { PDFDocument } from "pdf-lib";
import {
  GmailError,
  GMAIL_SENDER,
  gmailConfig,
  gmailAccessToken,
  sendGmail,
  sendNotification,
} from "../_shared/gmail.ts";
import { editPdf, type PdfEdit } from "../_shared/edit-pdf.ts";
import { generateSignedPdf } from "../_shared/pdf.ts";
import {
  emailAddress,
  tokenValue,
  placement,
  ValidationError,
  signaturePng,
  signatureMethodValue,
  documentSigners, documentFields, requireAppliedSignatures,
} from "../_shared/validation.ts";
const env = (key: string) => {
  const v = Deno.env.get(key);
  if (!v) throw new Error(`Missing server configuration: ${key}`);
  return v;
};
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
  auth: { persistSession: false, autoRefreshToken: false },
});
const origin = env("APP_ORIGIN");
const appUrl = env("APP_URL");
const invitationSecret = () => Deno.env.get("INVITATION_TOKEN_KEY") || env("SUPABASE_SERVICE_ROLE_KEY");
async function savedInviteToken(invitation: any) {
  const { data, error } = await db.from("invitation_token_vault").select("ciphertext,token_hash").eq("session_id", invitation.id).maybeSingle();
  if (error?.code === "42P01" || error?.code === "PGRST205") fail("Apply the invitation link storage migration before copying or resending invitations.", 409);
  check(error);
  if (!data || data.token_hash !== invitation.token_hash) return null;
  try { return await decryptInviteToken(data.ciphertext, invitation.id, invitation.token_hash, invitationSecret()); }
  catch { fail("The saved invitation could not be decrypted. Restore its original URL from the email; the existing link has not been changed.", 409); }
}
const inviteUrl = (token: string) => `${appUrl.replace(/\/$/, "")}/#/sign/${token}`;
const cors = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  Vary: "Origin",
  "Cache-Control": "no-store",
};
class HttpError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}
function fail(message: string, status = 400): never {
  throw new HttpError(message, status);
}
function check(error: unknown) {
  if (error) {
    console.error("Database/storage operation failed");
    fail("Unable to save or retrieve the document. Please retry.", 500);
  }
}
async function digest(value: string | Uint8Array) {
  const input =
    typeof value === "string" ? new TextEncoder().encode(value) : value;
  return Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", input as BufferSource),
    ),
  )
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("");
}
async function original(path: string) {
  const { data, error } = await db.storage.from("documents").download(path);
  check(error);
  return new Uint8Array(await data!.arrayBuffer());
}
async function signedUrl(path: string) {
  const { data, error } = await db.storage
    .from("documents")
    .createSignedUrl(path, 60);
  check(error);
  return data!.signedUrl;
}
async function audit(
  documentId: string,
  event: string,
  actor: string,
  sessionId?: string,
  metadata: object = {},
) {
  const { error } = await db.from("audit_records").insert({
    document_id: documentId,
    session_id: sessionId,
    event,
    actor,
    metadata,
  });
  check(error);
}
async function deliverNotifications(documentId?: string) {
  try {
    const { data: pending, error } = await db.rpc("claim_email_notifications", { p_document: documentId || null });
    check(error);
    if (!pending?.length) return;
    let token: string;
    try {
      token = await gmailAccessToken(gmailConfig((name) => Deno.env.get(name)));
    } catch {
      // Leased messages become eligible again after five minutes.
      console.error("Notification Gmail authorization failed; queued for retry");
      return;
    }
    // Send sequentially to bound memory when attaching large completed PDFs.
    for (const notice of pending) {
      try {
        let attachment;
        if (notice.kind === "completed") {
          // Use this immutable session's final bytes, including its audit certificates.
          const { data: session, error } = await db.from("signing_sessions").select("status,document_id").eq("id", notice.session_id).single();
          check(error);
          if (!session || session.status !== "completed" || session.document_id !== notice.document_id) throw new Error("Completion unavailable");
          const document = await documentFor(notice.document_id);
          const path = document.signed_path;
          if (!path || document.status !== "completed") throw new Error("Final PDF unavailable");
          const filename = documentPdfFilename(document.title);
          attachment = { filename, bytes: await original(path) };
        }
        const providerId = await sendNotification(token, notice.recipient, notice.subject, notice.message, notice.id, fetch, attachment);
        const { error } = await db.from("email_notifications").update({ status: "sent", sent_at: new Date().toISOString(), provider_id: providerId }).eq("id", notice.id).eq("attempts", notice.attempts);
        check(error);
      } catch {
        console.error("Notification delivery unconfirmed; queued for retry");
      }
    }
  } catch {
    console.error("Notification queue unavailable; signing state preserved");
  }
}
async function sessionFor(token: unknown) {
  const hash = await digest(tokenValue(token));
  const { data, error } = await db
    .from("signing_sessions")
    .select("*")
    .eq("token_hash", hash)
    .maybeSingle();
  check(error);
  if (
    !data ||
    data.status !== "pending" ||
    new Date(data.expires_at).getTime() <= Date.now()
  )
    fail("This signing link is expired, completed, or unavailable.", 410);
  return data;
}
async function documentFor(id: string, owner?: string) {
  let query = db.from("documents").select("*").eq("id", id).neq("status", "deleted");
  if (owner) query = query.eq("owner_id", owner);
  const { data, error } = await query.maybeSingle();
  check(error);
  if (!data) fail("Document not found.", 404);
  return data;
}
async function persistRecipient(owner: string, body: any) {
  const email = emailAddress(body.email);
  for (const value of [body.firstName, body.lastName])
    if (typeof value !== "string" || value.length > 100)
      fail("Use recipient names up to 100 characters.");
  if (!body.firstName.trim()) fail("Enter the recipient's first name.");
  const record = {
    owner_id: owner,
    email,
    first_name: body.firstName.trim(),
    last_name: body.lastName.trim(),
  };
  let result;
  if (body.recipientId) {
    if (
      typeof body.recipientId !== "string" ||
      !/^[a-f0-9-]{36}$/.test(body.recipientId)
    )
      fail("Invalid recipient ID.");
    result = await db
      .from("recipients")
      .update(record)
      .eq("id", body.recipientId)
      .eq("owner_id", owner)
      .select()
      .maybeSingle();
  } else
    result = await db
      .from("recipients")
      .upsert(record, { onConflict: "owner_id,email" })
      .select()
      .single();
  if (result.error?.code === "23505")
    fail(
      "Another saved recipient already uses this email. Select that contact or use a different email.",
      409,
    );
  check(result.error);
  if (!result.data) fail("Recipient not found.", 404);
  return result.data;
}
async function complete(body: any, request: Request) {
  if (
    body.consent !== true ||
    typeof body.name !== "string" ||
    body.name.trim().length < 1 ||
    body.name.length > 150
  )
    fail("Your full name and electronic signature consent are required.");
  if (body.signingDate && body.signingDate !== signingDate())
    fail(
      "The signing date changed. Refresh and review the current date before signing.",
    );
  const png = signaturePng(body.signature);
  const signatureMethod = signatureMethodValue(body.signatureMethod);
  const hash = await digest(tokenValue(body.token));
  const { data: s, error } = await db.rpc("claim_signing_session", {
    p_hash: hash,
  });
  if (error || !s)
    fail("This link is unavailable or another participant is signing. Please retry shortly.", 409);
  const path = `${s.document_id}/signed-${s.id}.pdf`;
  let stored = false,
    finished = false;
  try {
    const doc = await documentFor(s.document_id);
    const source = await original(doc.working_path || doc.prepared_path || doc.original_path);
    const assigned = doc.fields.filter((field: any) => (field.signer || "recipient") === s.signer_id);
    requireAppliedSignatures(assigned, body.appliedSignatureFields);
    const now = new Date().toISOString();
    const bytes = await generateSignedPdf(
      source,
      png,
      { ...doc, fields: assigned },
      s.id,
      s.recipient_email,
      body.name.trim(),
      now,
      "Possession of a private signing link",
      signatureMethod,
    );
    if (bytes.length > 10485760)
      fail(
        "The completed PDF exceeds the 10 MB storage limit. Contact the sender.",
      );
    const { error: uploadError } = await db.storage
      .from("documents")
      .upload(path, bytes, { contentType: "application/pdf", upsert: false });
    check(uploadError);
    stored = true;
    const { error: finishError } = await db.rpc("finish_signing_session", {
      p_session: s.id,
      p_path: path,
      p_metadata: {
        name: body.name.trim(),
        signature_method: signatureMethod,
        consent: true,
        consent_version: "2026-10-29",
        signed_at: now,
        signing_date: signingDate(now),
        signing_timezone: SIGNING_TIME_ZONE,
        sha256: await digest(bytes),
        input_sha256: await digest(source),
        original_sha256: await digest(await original(doc.original_path)),
        ip: request.headers.get("x-forwarded-for")?.slice(0, 200) || null,
        user_agent: request.headers.get("user-agent")?.slice(0, 300) || null,
      },
    });
    check(finishError);
    finished = true;
    await deliverNotifications(doc.id);
    return { completed: true };
  } catch (e) {
    // A failed/ambiguous finalization stays processing: never re-enable a token
    // after an uncertain commit. Operators inspect storage+DB before recovery.
    if (!stored && !finished) {
      const { error } = await db
        .from("signing_sessions")
        .update({ status: "pending" })
        .eq("id", s.id)
        .eq("status", "processing");
      if (error) console.error("Session recovery requires operator review");
    }
    throw e;
  }
}
Deno.serve(async (request) => {
  if (request.headers.get("origin") && request.headers.get("origin") !== origin)
    return new Response("Origin not allowed", { status: 403 });
  if (request.method === "OPTIONS")
    return new Response(null, { headers: cors, status: 204 });
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  try {
    if (request.method !== "POST") fail("Method not allowed.", 405);
    const multipart = request.headers
      .get("content-type")
      ?.startsWith("multipart/form-data");
    const maxBody = multipart ? 10485760 + 65536 : 400000;
    if (Number(request.headers.get("content-length") || 0) > maxBody)
      fail("Request too large.", 413);
    let body: any;
    if (multipart) {
      const form = await request.formData();
      body = {
        action: form.get("action"),
        documentId: form.get("documentId"),
        operation: form.get("operation"),
        page: Number(form.get("page")),
        range: form.get("range"),
        expectedPath: form.get("expectedPath"),
        file: form.get("file"),
      };
      try {
        body.fields = JSON.parse(String(form.get("fields") || "[]"));
      } catch {
        fail("Invalid field layout.");
      }
      if (body.action !== "edit_pdf") fail("Unsupported upload action.");
    } else {
      const raw = await request.text();
      if (raw.length > maxBody) fail("Request too large.", 413);
      try {
        body = JSON.parse(raw);
      } catch {
        fail("Invalid JSON.");
      }
    }
    if (!body || typeof body.action !== "string") fail("Invalid request.");
    if (body.action === "session") {
      const s = await sessionFor(body.token),
        doc = await documentFor(s.document_id);

      return json({
        title: doc.title,
        email: s.recipient_email,
        fields: doc.fields.filter((f: any) => (f.signer || "recipient") === s.signer_id),
        signer_id: s.signer_id,
        recipient_name: s.signer_name || doc.recipient_name,
        expires_at: s.expires_at,
        url: await signedUrl(doc.working_path || doc.prepared_path || doc.original_path),
      });
    }
    if (body.action === "viewed") {
      const session = await sessionFor(body.token);
      const { error } = await db.rpc("mark_document_viewed", { p_session: session.id });
      check(error);
      await deliverNotifications(session.document_id);
      return json({ ok: true });
    }
    // For Supabase Cron only; never expose this credential to the frontend.
    if (body.action === "process_notifications") {
      if (request.headers.get("authorization") !== `Bearer ${env("SUPABASE_SERVICE_ROLE_KEY")}`)
        fail("Unauthorized.", 401);
      await deliverNotifications();
      return json({ ok: true });
    }
    if (body.action === "complete") return json(await complete(body, request));
    // verify_jwt is off for account-free recipients. Every admin action must pass
    // real Supabase JWT validation AND explicit membership, not just CORS checks.
    const bearer = request.headers
      .get("authorization")
      ?.replace(/^Bearer\s+/i, "");
    if (!bearer) fail("Sign in to continue.", 401);
    const {
      data: { user },
      error: authError,
    } = await db.auth.getUser(bearer);
    if (authError || !user) fail("Sign in to continue.", 401);
    const { data: admin, error: adminError } = await db
      .from("admins")
      .select("user_id")
      .eq("user_id", user.id)
      .maybeSingle();
    check(adminError);
    if (!admin) fail("Administrator access is required.", 403);
    if (body.action === "gmail_status") {
      await gmailAccessToken(gmailConfig(name => Deno.env.get(name)));
      return json({ connected: true, sender: GMAIL_SENDER });
    }
    if (body.action === "list") {
      const { data, error } = await db
        .from("documents")
        .select("*")
        .eq("owner_id", user.id)
        .neq("status", "deleted")
        .order("created_at", { ascending: false });
      check(error);
      return json({ documents: data });
    }
    if (body.action === "recipients") {
      const { data, error } = await db
        .from("recipients")
        .select("*")
        .eq("owner_id", user.id)
        .order("first_name");
      check(error);
      return json({ recipients: data });
    }
    if (body.action === "save_recipient")
      return json({ recipient: await persistRecipient(user.id, body) });
    if (body.action === "delete_recipient") {
      if (
        typeof body.recipientId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(body.recipientId)
      )
        fail("Invalid recipient ID.");
      const { data, error } = await db
        .from("recipients")
        .delete()
        .eq("id", body.recipientId)
        .eq("owner_id", user.id)
        .select("id")
        .maybeSingle();
      check(error);
      if (!data) fail("Recipient not found.", 404);
      return json({ deleted: true });
    }
    if (body.action === "create") {
      if (
        typeof body.title !== "string" ||
        body.title.length < 1 ||
        body.title.length > 200
      )
        fail("Use a filename between 1 and 200 characters.");
      const id = crypto.randomUUID(),
        path = `${user.id}/${id}/original.pdf`;
      const { error } = await db.from("documents").insert({
        id,
        owner_id: user.id,
        title: body.title,
        original_path: path,
      });
      check(error);
      return json({ id, path });
    }
    if (
      typeof body.documentId !== "string" ||
      !/^[a-f0-9-]{36}$/.test(body.documentId)
    )
      fail("Invalid document ID.");
    const doc = await documentFor(body.documentId, user.id);
    if (body.action === "delete_draft") {
      if (doc.status !== "draft") fail("Only draft documents can be deleted.", 409);
      const result = await db.rpc("delete_document_draft", { p_document: doc.id, p_owner: user.id });
      if (result.error) fail("This document is no longer a draft. Refresh before trying again.", 409);
      return json({ deleted: true });
    }
    if (body.action === "restore_draft") {
      if (doc.status !== "draft" || typeof body.path !== "string" || !Number.isInteger(body.revision)) fail("Invalid draft restore.", 409);
      if (typeof body.title !== "string" || !body.title.trim() || body.title.length > 200) fail("Invalid document filename.");
      const { data: version, error } = await db.from("draft_pdf_versions").select("path").eq("document_id", doc.id).eq("path", body.path).maybeSingle();
      check(error);
      if (!version) fail("Unknown document version.", 409);
      const pdf = await PDFDocument.load(await original(version.path));
      const signers = documentSigners(body.signers ?? doc.signers);
      const fields = documentFields(body.fields, pdf.getPageCount(), signers, false);
      const result = await db.rpc("restore_document_draft", { p_signers: signers, p_document: doc.id, p_owner: user.id, p_expected_path: body.expectedPath, p_revision: body.revision, p_path: version.path, p_fields: fields, p_title: body.title.trim() });
      if (result.error) fail("Document changed. Refresh before restoring.", 409);
      return json({ ok: true });
    }
    if (body.action === "save_draft") {
      if (doc.status !== "draft" || doc.original_path !== body.expectedPath)
        fail("Document changed. Refresh before saving.", 409);
      if (!Number.isInteger(body.revision) || body.revision < 0) fail("Invalid draft revision.");
      const pdf = await PDFDocument.load(await original(doc.original_path));
      const signers = documentSigners(body.signers ?? doc.signers);
      const fields = documentFields(body.fields, pdf.getPageCount(), signers, false);
      const { data, error } = await db.from("documents")
        .update({ fields, signers, draft_revision: body.revision + 1 })
        .eq("id", doc.id).eq("status", "draft").eq("original_path", body.expectedPath)
        .eq("draft_revision", body.revision).select("draft_revision").maybeSingle();
      check(error);
      if (!data) fail("This draft changed in another tab. Refresh before saving.", 409);
      return json({ revision: data.draft_revision });
    }
    if (body.action === "edit_pdf") {
      if (doc.status !== "draft" || body.expectedPath !== doc.original_path)
        fail(
          "PDF changed or is no longer a draft. Refresh before editing.",
          409,
        );
      let addition: Uint8Array | undefined;
      if (body.file instanceof File) {
        if (body.file.size > 10485760) fail("Choose a PDF smaller than 10 MB.");
        addition = new Uint8Array(await body.file.arrayBuffer());
      }
      let edited;
      try {
        edited = await editPdf(
          await original(doc.original_path),
          body.operation as PdfEdit,
          body.page,
          body.fields,
          addition,
          body.range,
        );
      } catch (e) {
        if (e instanceof ValidationError) throw e;
        fail("Unable to edit this PDF. Use valid, unencrypted PDF files.");
      }
      if (edited.bytes.length > 10485760) fail("Edited PDF exceeds 10 MB.");
      const path = `${user.id}/${doc.id}/revision-${crypto.randomUUID()}.pdf`;
      const { error: uploadError } = await db.storage
        .from("documents")
        .upload(path, edited.bytes, {
          contentType: "application/pdf",
          upsert: false,
        });
      check(uploadError);
      const { error } = await db.rpc("edit_draft_pdf", {
        p_document: doc.id,
        p_owner: user.id,
        p_expected_path: doc.original_path,
        p_new_path: path,
        p_fields: edited.fields,
        p_metadata: {
          operation: body.operation,
          page: body.page,
          range: body.range,
          pages: edited.pages,
          previous_path: doc.original_path,
          new_path: path,
          sha256: await digest(edited.bytes),
        },
      });
      if (error)
        fail(
          "Edit could not be confirmed. Refresh to check the current PDF before retrying.",
          409,
        );
      return json({ ok: true, pages: edited.pages });
    }
    if (body.action === "rename") {
      if (doc.status !== "draft")
        fail("Only draft documents can be renamed.", 409);
      if (
        typeof body.title !== "string" ||
        !body.title.trim() ||
        body.title.length > 200
      )
        fail("Use a filename between 1 and 200 characters.");
      const { data, error } = await db
        .from("documents")
        .update({ title: body.title.trim() })
        .eq("id", doc.id)
        .eq("status", "draft")
        .eq("draft_revision", doc.draft_revision)
        .select("draft_revision")
        .maybeSingle();
      check(error);
      if (!data) fail("Document changed. Refresh before renaming.", 409);
      return json({ ok: true, revision: data.draft_revision });
    }
    if (body.action === "uploaded") {
      if (doc.status !== "uploading") fail("Document is already uploaded.");
      const bytes = await original(doc.original_path);
      let parsed;
      try {
        parsed = await PDFDocument.load(bytes);
      } catch {
        return fail("Use an unencrypted, valid PDF.");
      }
      if (parsed.getPageCount() < 1 || parsed.getPageCount() > 100)
        fail("PDF must have 1–100 pages.");
      const { error } = await db
        .from("documents")
        .update({ status: "draft" })
        .eq("id", doc.id)
        .eq("status", "uploading");
      check(error);
      await audit(doc.id, "document_uploaded", user.email || user.id);
      return json({ ok: true });
    }
    if (body.action === "detail") {
      await deliverNotifications(doc.id);
      const { data, error } = await db
        .from("audit_records")
        .select("*")
        .eq("document_id", doc.id)
        .order("created_at");
      check(error);
      const { data: invitations, error: invitationError } = await db.from("signing_sessions")
        .select("id,signer_id,signer_name,recipient_email,status,expires_at,viewed_at,completed_at,delivery,batch_id")
        .eq("document_id", doc.id).order("created_at");
      check(invitationError);
      return json({
        invitations: (invitations || []).filter(invitation => invitation.batch_id === doc.active_batch),
        capabilities: { copyInvitation: true, resendInvitation: true, pdfEditing: true, pdfPageRanges: true, draftAutosave: true, draftRestore: true, documentSigners: true },
        document: doc,
        audit: data,
        url:
          doc.status === "uploading"
            ? null
            : await signedUrl(
                doc.signed_path ||
                  (doc.status === "sent" ? doc.working_path || doc.prepared_path : null) ||
                  doc.original_path,
              ),
      });
    }
    if (["copy_invitation", "restore_invitation_link", "resend_invitation"].includes(body.action)) {
      if (doc.status !== "sent" || typeof body.sessionId !== "string") fail("Choose an unfinished invitation.", 409);
      const { data: invitation, error } = await db.from("signing_sessions").select("*").eq("id", body.sessionId).eq("document_id", doc.id).maybeSingle();
      check(error);
      if (!invitation || invitation.status !== "pending" || invitation.batch_id !== doc.active_batch) fail("This participant has signed or their invitation changed.", 409);
      if (body.action === "restore_invitation_link") {
        let token: string;
        try { token = tokenFromInviteUrl(body.link); } catch (error) { fail((error as Error).message); }
        if (await digest(token!) !== invitation.token_hash) fail("That URL does not match this participant's current invitation. Nothing was changed.", 409);
        const ciphertext = await encryptInviteToken(token!, invitation.id, invitation.token_hash, invitationSecret());
        const result = await db.rpc("save_existing_invitation_token", { p_document: doc.id, p_owner: user.id, p_session: invitation.id, p_expected_hash: invitation.token_hash, p_ciphertext: ciphertext });
        if (result.error) fail("Could not save this invitation URL. Apply the link storage migration and refresh before retrying.", 409);
        return json({ link: inviteUrl(token!), expires_at: invitation.expires_at });
      }
      const token = await savedInviteToken(invitation);
      if (!token) return json({ available: false, needsOriginalLink: true });
      const link = inviteUrl(token);
      if (body.action === "copy_invitation") return json({ link, expires_at: invitation.expires_at });
      // A reminder extends this invitation, preserving its token and all previous emails.
      // Check Gmail BEFORE modifying expiry, including invitations initially created as share links.
      const gmailToken = await gmailAccessToken(gmailConfig(name => Deno.env.get(name)));
      const renewed = await db.rpc("renew_signing_invitation", { p_document: doc.id, p_owner: user.id, p_session: invitation.id, p_expected_hash: invitation.token_hash, p_hash: invitation.token_hash, p_delivery: "email" });
      if (renewed.error) fail("The invitation changed or someone is signing. Refresh and try again shortly.", 409);
      try {
        const messageId = await sendGmail(gmailToken, invitation.recipient_email, doc.title, link, crypto.randomUUID(), fetch, true, invitation.id);
        await audit(doc.id, "reminder_accepted_by_provider", invitation.recipient_email, invitation.id, { message_id: messageId, expires_at: renewed.data.expires_at });
      } catch {
        fail("The invitation is still valid, but email delivery could not be confirmed. Copy its URL to share it, or retry the reminder.", 502);
      }
      return json({ sent: true, link, expires_at: renewed.data.expires_at });
    }
    if (body.action === "download") {
      if (doc.status !== "completed" || !doc.signed_path)
        fail("Document is not completed.");
      await audit(doc.id, "signed_document_downloaded", user.email || user.id);
      return json({ url: await signedUrl(doc.signed_path) });
    }
    if (body.action === "revoke") {
      const { error } = await db.rpc("revoke_signing_session", {
        p_document: doc.id,
        p_owner: user.id,
      });
      if (error)
        fail(
          "Cannot edit a completed document. Refresh to check its current status.",
          409,
        );
      return json({ ok: true });
    }
    if (body.action === "send") {
      if (doc.status !== "draft")
        fail("Only draft documents can be sent.", 409);
      if (user.email?.toLowerCase() !== "readyreadymotors9999@gmail.com")
        fail(
          "Sign in as readyreadymotors9999@gmail.com to sign as Lichen Wang.",
          403,
        );
      if (body.consent !== true)
        fail("Lichen Wang must consent to signing this document.");
      if (body.signingDate && body.signingDate !== signingDate())
        fail("The signing date changed. Review today’s date before sending.");
      const companyPng = signaturePng(body.signature);
      const companyMethod = signatureMethodValue(body.signatureMethod);
      if (!["email", "share"].includes(body.delivery))
        fail("Choose email invitation or share link.");
      const delivery = body.delivery;
      const signers = documentSigners(doc.signers);
      if (!signers.length) fail("Add at least one signer to this document.");
      const source = await original(doc.original_path);
      const pdf = await PDFDocument.load(source), fields = documentFields(body.fields, pdf.getPageCount(), signers);
      requireAppliedSignatures(fields.filter(field => field.signer === "company"), body.appliedSignatureFields);
      // Verify all fields map to valid page rotations before sending an invitation.
      for (const f of fields) {
        const p = pdf.getPage(f.page - 1);
        placement(f, p.getCropBox(), p.getRotation().angle);
      }
      // Share links do not require an email provider at all.
      const gmailToken =
        delivery === "email"
          ? await gmailAccessToken(gmailConfig((name) => Deno.env.get(name)))
          : "";
      const sessions = await Promise.all(signers.map(async signer => {
        const token = Array.from(crypto.getRandomValues(new Uint8Array(32))).map(value => value.toString(16).padStart(2, "0")).join("");
        const id = crypto.randomUUID(), hash = await digest(token);
        return { id, signer_id: signer.id, name: signer.name, email: signer.email, token, hash, ciphertext: await encryptInviteToken(token, id, hash, invitationSecret()) };
      }));
      const signedAt = new Date().toISOString(),
        attempt = crypto.randomUUID();
      const preparedPath = `${user.id}/${doc.id}/prepared-${attempt}.pdf`;
      const prepared = await generateSignedPdf(
        source,
        companyPng,
        { id: doc.id, fields: fields.filter((f) => f.signer === "company") },
        attempt,
        "readyreadymotors9999@gmail.com",
        "Lichen Wang",
        signedAt,
        "Authenticated Supabase administrator (Lichen Wang)",
        companyMethod,
      );
      if (prepared.length > 10485760)
        fail("Prepared PDF exceeds the 10 MB storage limit.");
      const { error: preparedError } = await db.storage
        .from("documents")
        .upload(preparedPath, prepared, {
          contentType: "application/pdf",
          upsert: false,
        });
      check(preparedError);
      const { error } = await db.rpc("issue_document_sessions_with_tokens", {
        p_document: doc.id, p_owner: user.id, p_revision: doc.draft_revision,
        p_source: doc.original_path, p_path: preparedPath, p_fields: fields,
        p_signers: signers, p_sessions: sessions.map(({ token: _token, ...session }) => session), p_delivery: delivery,
        p_metadata: {
          source_path: doc.original_path,
          name: "Lichen Wang",
          signature_method: companyMethod,
          email: "readyreadymotors9999@gmail.com",
          consent: true,
          consent_version: "2026-10-29",
          signed_at: signedAt,
          signing_date: signingDate(signedAt),
          signing_timezone: SIGNING_TIME_ZONE,
          sha256: await digest(prepared),
          original_sha256: await digest(source),
          prepared_path: preparedPath,
          ip: request.headers.get("x-forwarded-for")?.slice(0, 200) || null,
        },
      });
      if (error) {
        if (error.code === "PGRST202") fail("Apply migration 202612100001 before sending invitations with recoverable links.", 409);
        // Leave an orphan on an ambiguous transaction response: never delete
        // a PDF that a committed invitation may already reference.
        fail(
          "Document changed or invitation could not be confirmed. Refresh before retrying.",
          409,
        );
      }
      const links = sessions.map(session => ({ name: session.name, email: session.email, link: inviteUrl(session.token) }));
      if (delivery === "share") return json({ links, link: links.length === 1 ? links[0].link : undefined, expires_at: new Date(Date.now()+72*3600000).toISOString() });
      try {
        for (const session of sessions) {
          const link = links.find(item => item.email === session.email)!.link;
          const messageId = await sendGmail(gmailToken, session.email, doc.title, link, session.id);
          await audit(doc.id, "email_accepted_by_provider", session.email, session.id, { provider: "gmail", message_id: messageId, sender: "readyreadymotors9999@gmail.com" });
        }
      } catch (error) {
        // Revoke the whole batch, including any invitations already accepted by Gmail.
        const result = await db.rpc("cancel_failed_invitation", { p_document: doc.id, p_owner: user.id, p_session: sessions[0].id });
        if (result.error) console.error("Failed invitation batch needs operator review");
        throw error;
      }
      return json({ sent: true, links, link: links.length === 1 ? links[0].link : undefined });
    }
    fail("Unknown action.", 404);
  } catch (e) {
    const status =
      e instanceof GmailError
        ? 502
        : e instanceof HttpError
          ? e.status
          : e instanceof ValidationError
            ? 400
            : 500;
    // Never send raw SDK/provider errors or log request bodies containing tokens.
    const safe =
      e instanceof HttpError ||
      e instanceof ValidationError ||
      e instanceof GmailError
        ? e.message
        : "Request could not be completed. Contact the sender or retry.";
    return json({ error: safe }, status);
  }
});

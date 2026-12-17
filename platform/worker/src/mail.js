// Outgoing email (password reset links only). Optional: without RESEND_API_KEY and MAIL_FROM nothing is sent, and
// people are told to ask their organisation owner or OPIIUS for a reset link instead.
// MAIL_FROM must be an address on a domain verified in Resend, e.g. "Hugo Trade Shield <no-reply@opiius.online>".
export const mailConfigured = (env) => !!(env.RESEND_API_KEY && env.MAIL_FROM);

export async function sendMail(env, { to, subject, text }) {
  if (!mailConfigured(env)) return false;
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, text }),
    });
    if (!r.ok) console.error("mail send failed", r.status);
    return r.ok;
  } catch (e) { console.error("mail send failed", e?.message); return false; }
}

// Paste into a new Google Apps Script project (script.google.com) signed in as the Gmail the invites come from.
// Project Settings > Script properties: add SECRET = a long random text, the same as the MAIL_SCRIPT_SECRET Supabase secret.
// Deploy > New deployment > Web app: Execute as "Me", Who has access "Anyone"; copy the /exec URL into MAIL_SCRIPT_URL.
// Only the invite-team function knows the secret, so nobody else can send through it. Gmail allows about 100 recipients a day.
function doPost(e) {
  var out = function (o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON) }
  try {
    var m = JSON.parse(e.postData.contents)
    var secret = PropertiesService.getScriptProperties().getProperty('SECRET')
    if (!secret || m.secret !== secret) return out({ ok: false, error: 'bad secret' })
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m.to || '')) return out({ ok: false, error: 'bad address' })
    // The sender's name is the Tournament's; the address stays this Gmail's. Replies go to the Organiser who sent the invite.
    var mail = { to: m.to, subject: String(m.subject).slice(0, 200), body: String(m.body).slice(0, 5000) }
    var from = String(m.from || '').replace(/[\r\n<>"]/g, ' ').trim().slice(0, 100)
    if (from) mail.name = from
    if (/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(m.replyTo || '')) mail.replyTo = m.replyTo
    MailApp.sendEmail(mail)
    return out({ ok: true })
  } catch (err) {
    return out({ ok: false, error: String(err) })
  }
}

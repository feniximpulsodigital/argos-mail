const escapeHtml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function welcomeEmail(input: {
  to: string;
  name: string;
  company: string;
  activationUrl: string;
  consoleUrl: string;
}) {
  const text = [
    `Olá, ${input.name}!`,
    '',
    `A conta da ${input.company} no Argos Mail está pronta.`,
    '',
    'Para definir sua senha e entrar no console, abra o link abaixo (válido por 7 dias):',
    input.activationUrl,
    '',
    `Depois disso, o endereço do seu console é ${input.consoleUrl}`,
    '',
    'Equipe Argos Mail',
  ].join('\n');
  const html = `<!doctype html><html lang="pt-BR"><body style="font-family:system-ui,sans-serif;color:#0f172a">
<p>Olá, ${escapeHtml(input.name)}!</p>
<p>A conta da <strong>${escapeHtml(input.company)}</strong> no Argos Mail está pronta.</p>
<p><a href="${escapeHtml(input.activationUrl)}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Definir senha e entrar</a></p>
<p style="color:#475569;font-size:13px">O link vale por 7 dias. Depois disso, o endereço do seu console é
<a href="${escapeHtml(input.consoleUrl)}">${escapeHtml(input.consoleUrl)}</a>.</p>
<p>Equipe Argos Mail</p></body></html>`;
  return { to: input.to, subject: 'Sua conta no Argos Mail está pronta', text, html };
}

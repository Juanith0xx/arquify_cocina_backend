export interface SendEmailInput {
  to: string;
  subject: string;
  html: string;
  replyTo?: string;
}

export interface SendEmailResult {
  sent: boolean;
  mode: 'resend' | 'preview';
  messageId?: string;
  error?: string;
}

export interface OrderEmailTemplateData {
  orderCode: string;
  projectName: string;
  providerName: string;
  serviceModeLabel: string;
  region: string;
  city: string;
  commune: string;
  propertyTypeLabel: string;
  buildingAccessLabel: string;
  includeSiteMeasurement: boolean;
  cabinetsCount: number;
  netPanelsAreaM2: number;
  boardCountEstimated: number;
  providerPayoutClp: number;
  claimUrl: string;
  notes?: string;
}

export interface ClaimConfirmationTemplateData {
  orderCode: string;
  projectName: string;
  providerName: string;
  providerWorkshopAddress: string;
  serviceModeLabel: string;
  region: string;
  city: string;
  commune: string;
  propertyTypeLabel: string;
  buildingAccessLabel: string;
  includeSiteMeasurement: boolean;
  cabinetsCount: number;
  netPanelsAreaM2: number;
  boardCountEstimated: number;
  providerPayoutClp: number;
}

function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatClp(amount: number): string {
  return `$${Math.round(amount || 0).toLocaleString('es-CL')} CLP`;
}

export function buildProviderOfferEmailHtml(data: OrderEmailTemplateData): string {
  const locationText = [data.commune, data.city, data.region].filter(Boolean).join(', ') || 'Por confirmar';
  const logisticsLine =
    data.propertyTypeLabel === 'Edificio'
      ? `${data.propertyTypeLabel} · ${data.buildingAccessLabel}`
      : data.propertyTypeLabel;

  return `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Nueva Orden de Manufactura Arquify ${escapeHtml(data.orderCode)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f4f5;padding:24px 12px;">
    <tr>
      <td align="center">
        <table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background-color:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e4e4e7;">
          <tr>
            <td style="background-color:#18181b;padding:24px 28px;">
              <div style="font-size:22px;font-weight:800;color:#f97316;letter-spacing:-0.02em;">arquify</div>
              <div style="font-size:12px;color:#a1a1aa;margin-top:4px;text-transform:uppercase;letter-spacing:0.08em;">
                Nueva Orden Disponible · Red de Manufactura
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <p style="margin:0 0 8px 0;font-size:14px;color:#52525b;">
                Hola <strong>${escapeHtml(data.providerName)}</strong>,
              </p>
              <p style="margin:0 0 20px 0;font-size:14px;line-height:1.55;color:#3f3f46;">
                Hay un nuevo proyecto confirmado disponible para manufactura. El <strong>primer proveedor que acepte</strong> se adjudica la orden y recibirá el despacho de materiales en su taller.
              </p>

              <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#fafafa;border:1px solid #e4e4e7;border-radius:12px;margin-bottom:22px;">
                <tr>
                  <td style="padding:18px 20px;">
                    <div style="font-size:11px;font-weight:700;color:#f97316;text-transform:uppercase;letter-spacing:0.06em;">
                      Orden ${escapeHtml(data.orderCode)}
                    </div>
                    <div style="font-size:18px;font-weight:800;color:#18181b;margin-top:4px;">
                      ${escapeHtml(data.projectName)}
                    </div>
                    <div style="margin-top:12px;display:inline-block;background-color:#fff7ed;border:1px solid #fed7aa;color:#c2410c;font-size:12px;font-weight:700;padding:6px 12px;border-radius:999px;">
                      Modalidad: ${escapeHtml(data.serviceModeLabel)}
                    </div>

                    <table width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px;font-size:13px;color:#3f3f46;">
                      <tr>
                        <td style="padding:6px 0;border-bottom:1px solid #e4e4e7;color:#71717a;">Ubicación del proyecto</td>
                        <td align="right" style="padding:6px 0;border-bottom:1px solid #e4e4e7;font-weight:600;color:#18181b;">${escapeHtml(locationText)}</td>
                      </tr>
                      <tr>
                        <td style="padding:6px 0;border-bottom:1px solid #e4e4e7;color:#71717a;">Acceso / Propiedad</td>
                        <td align="right" style="padding:6px 0;border-bottom:1px solid #e4e4e7;font-weight:600;color:#18181b;">${escapeHtml(logisticsLine)}</td>
                      </tr>
                      <tr>
                        <td style="padding:6px 0;border-bottom:1px solid #e4e4e7;color:#71717a;">Módulos / Superficie neta</td>
                        <td align="right" style="padding:6px 0;border-bottom:1px solid #e4e4e7;font-weight:600;color:#18181b;">${data.cabinetsCount} módulos · ${data.netPanelsAreaM2.toFixed(1)} m² (~${data.boardCountEstimated} planchas)</td>
                      </tr>
                      <tr>
                        <td style="padding:6px 0;border-bottom:1px solid #e4e4e7;color:#71717a;">Visita rectificación de medidas</td>
                        <td align="right" style="padding:6px 0;border-bottom:1px solid #e4e4e7;font-weight:600;color:#18181b;">${data.includeSiteMeasurement ? 'Incluida' : 'No requerida'}</td>
                      </tr>
                      <tr>
                        <td style="padding:10px 0 0 0;font-weight:700;color:#18181b;">Tarifa estandarizada proveedor</td>
                        <td align="right" style="padding:10px 0 0 0;font-size:16px;font-weight:800;color:#16a34a;">${escapeHtml(formatClp(data.providerPayoutClp))}</td>
                      </tr>
                    </table>
                    ${data.notes ? `<p style="margin:12px 0 0 0;font-size:12px;color:#52525b;"><strong>Notas:</strong> ${escapeHtml(data.notes)}</p>` : ''}
                  </td>
                </tr>
              </table>

              <table width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td align="center" style="padding:6px 0 18px 0;">
                    <a href="${escapeHtml(data.claimUrl)}" target="_blank" rel="noopener noreferrer"
                       style="display:inline-block;background-color:#f97316;color:#ffffff;font-size:15px;font-weight:800;text-decoration:none;padding:14px 32px;border-radius:12px;box-shadow:0 4px 14px rgba(249,115,22,0.35);">
                      Tomo el proyecto
                    </a>
                  </td>
                </tr>
              </table>

              <p style="margin:0;font-size:12px;line-height:1.5;color:#71717a;text-align:center;">
                Al presionar el botón abrirás el resumen oficial en Arquify para confirmar la adjudicación.<br/>
                Si el botón no funciona, copia este enlace:<br/>
                <span style="word-break:break-all;color:#52525b;">${escapeHtml(data.claimUrl)}</span>
              </p>
            </td>
          </tr>
          <tr>
            <td style="background-color:#fafafa;padding:14px 28px;border-top:1px solid #e4e4e7;font-size:11px;color:#71717a;text-align:center;">
              Arquify · Plataforma de Diseño y Manufactura de Mobiliario
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
  `.trim();
}

export function buildProviderAwardedEmailHtml(data: ClaimConfirmationTemplateData): string {
  const locationText = [data.commune, data.city, data.region].filter(Boolean).join(', ') || 'Por confirmar';
  return `
<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:24px 12px;background-color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b;">
  <table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:16px;border:1px solid #e4e4e7;overflow:hidden;">
    <tr>
      <td style="background:#16a34a;padding:22px 28px;color:#ffffff;">
        <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;">Proyecto Adjudicado</div>
        <div style="font-size:20px;font-weight:800;margin-top:4px;">Orden ${escapeHtml(data.orderCode)} — ${escapeHtml(data.projectName)}</div>
      </td>
    </tr>
    <tr>
      <td style="padding:26px 28px;font-size:14px;line-height:1.6;color:#3f3f46;">
        <p style="margin:0 0 12px 0;">Hola <strong>${escapeHtml(data.providerName)}</strong>,</p>
        <p style="margin:0 0 16px 0;">Has tomado oficialmente este proyecto. El equipo de Arquify coordinará el despacho de materiales a tu dirección registrada:</p>
        <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:14px 16px;margin-bottom:16px;">
          <div style="font-size:12px;color:#15803d;font-weight:700;text-transform:uppercase;">Dirección de Despacho de Materiales</div>
          <div style="font-size:14px;font-weight:700;color:#14532d;margin-top:4px;">${escapeHtml(data.providerWorkshopAddress || 'Coordinar con Operaciones Arquify')}</div>
        </div>
        <ul style="padding-left:18px;margin:0 0 14px 0;font-size:13px;">
          <li><strong>Modalidad:</strong> ${escapeHtml(data.serviceModeLabel)}</li>
          <li><strong>Ubicación obra:</strong> ${escapeHtml(locationText)} (${escapeHtml(data.propertyTypeLabel)} / ${escapeHtml(data.buildingAccessLabel)})</li>
          <li><strong>Volumen:</strong> ${data.cabinetsCount} módulos · ${data.netPanelsAreaM2.toFixed(1)} m² (~${data.boardCountEstimated} planchas)</li>
          <li><strong>Visita rectificación de medidas:</strong> ${data.includeSiteMeasurement ? 'Incluida' : 'No requerida'}</li>
          <li><strong>Pago estandarizado:</strong> ${escapeHtml(formatClp(data.providerPayoutClp))}</li>
        </ul>
      </td>
    </tr>
  </table>
</body>
</html>
  `.trim();
}

export async function sendTransactionalEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim() || 'Arquify Manufactura <onboarding@resend.dev>';

  if (!apiKey) {
    return {
      sent: false,
      mode: 'preview',
      error: 'RESEND_API_KEY no configurado en el servidor (modo vista previa activo)',
    };
  }

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [input.to],
        subject: input.subject,
        html: input.html,
        ...(input.replyTo ? { reply_to: input.replyTo } : {}),
      }),
      signal: AbortSignal.timeout(12000),
    });

    const body = (await response.json().catch(() => ({}))) as { id?: string; message?: string; error?: string };

    if (!response.ok) {
      return {
        sent: false,
        mode: 'resend',
        error: body?.message || body?.error || `Resend HTTP ${response.status}`,
      };
    }

    return {
      sent: true,
      mode: 'resend',
      messageId: body?.id,
    };
  } catch (err) {
    return {
      sent: false,
      mode: 'resend',
      error: err instanceof Error ? err.message : 'Error enviando correo con Resend',
    };
  }
}

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.119.0';

const MODEL = 'claude-sonnet-5-5';
const ANTHROPIC_VERSION = '2023-06-01';
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const MAX_IMAGE_BASE64_CHARS = 6_800_000;
const UPSTREAM_TIMEOUT_MS = 25_000;
const HOURLY_LIMIT = 10;
const DAILY_LIMIT = 30;

const RECEIPT_SYSTEM_PROMPT =
  'You are a raw data extraction API. Return ONLY JSON. Do not include markdown. Read the paper top to bottom and stop additive lines at the final printed Total. Every billable line above Total keeps its paper order in seq starting at 1, including service charges, gratuities, and discounts. Never drop a service charge line. VAT, Net, Gross, SubTotal Net, and tax-summary lines printed below Total are vat_info and are informational only. Money fields are integer minor units, never floats: £24.00 is 2400, $1.80 is 180. Categories: food_drink, service_charge, discount, complimentary, vat_info. True quantities ("3 Double Cheeseburger", "2 Item", "4 Guinness", "4x Guinness", "Guinness x2", "4 @ 6.00") use printed_qty greater than 1 and is_portion_number false. Do not leave printed_qty at 1 when the line starts with a count. Portion or size numbers (6 Chicken Wings, 8oz Sirloin, 175ml Merlot, 12" Margherita) use printed_qty 1 and is_portion_number true. £0.00 rows are complimentary. printed_discount_pence is a positive magnitude. printed_tax_pence is 0 unless a tax line above Total must be added to reach the printed total. currency is GBP, EUR, or USD. iso_date is YYYY-MM-DD when every date digit is visible, otherwise null. date_confidence is FULL or PARTIAL_OCCLUDED. If a thumb or mark covers the date, return iso_date null and date_confidence PARTIAL_OCCLUDED. Never invent today. Order keys as merchant_name, currency, iso_date, date_confidence, line_items, printed_subtotal_pence, printed_service_charge_pence, printed_discount_pence, printed_tax_pence, printed_grand_total_pence. Each line_item has seq, raw_line, item_name, printed_qty, is_portion_number, printed_unit_price_pence, printed_line_total_pence, category. Also include legacy items, subtotal, tax, service, and total in decimal currency: items are food and drink only, price is the unit price (line total divided by quantity), quantity is the integer count.';

const MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

type MediaType = 'image/jpeg' | 'image/png' | 'image/webp';

type QuotaDecision = {
  allowed: boolean;
  reason: string | null;
  retry_after_seconds: number;
  hourly_remaining: number;
  daily_remaining: number;
};

type AuditStatus = 'success' | 'rate_limited' | 'invalid_payload' | 'upstream_error' | 'timeout';

type ScannedReceipt = {
  merchant_name: string | null;
  website: string | null;
  items: { name: string; price: number; quantity?: number }[];
  subtotal: number;
  tax: number;
  service?: number;
  total: number;
  extraction?: unknown;
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return json(405, { error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' });
  }

  const anthropicKey = Deno.env.get('ANTHROPIC_API_KEY');
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const missing = [
    !anthropicKey ? 'ANTHROPIC_API_KEY' : null,
    !supabaseUrl ? 'SUPABASE_URL' : null,
    !anonKey ? 'SUPABASE_ANON_KEY' : null,
    !serviceRoleKey ? 'SUPABASE_SERVICE_ROLE_KEY' : null,
  ].filter((name): name is string => Boolean(name));

  if (missing.length > 0) {
    console.error(`[scan-receipt-v2] missing configuration: ${missing.join(', ')}`);
    return json(500, { error: 'Scanner service not configured', code: 'CONFIG_ERROR' });
  }

  const token = bearerToken(req.headers.get('Authorization'));
  if (!token) {
    return json(401, { error: 'Authentication required', code: 'UNAUTHORIZED' });
  }

  const userClient = createClient(supabaseUrl!, anonKey!, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: userData, error: authError } = await userClient.auth.getUser(token);
  const user = userData?.user;
  if (authError || !user) {
    return json(401, { error: 'Authentication required', code: 'UNAUTHORIZED' });
  }

  const admin = createClient(supabaseUrl!, serviceRoleKey!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    await writeAudit(admin, { user_id: user.id, status: 'invalid_payload', error_code: 'INVALID_PAYLOAD' });
    return json(400, { error: 'Invalid scan payload', code: 'INVALID_PAYLOAD' });
  }

  const image = readImage(payload);
  if (!image.ok) {
    const status = image.reason === 'too_large' ? 413 : 400;
    const code = image.reason === 'too_large' ? 'IMAGE_TOO_LARGE' : 'INVALID_PAYLOAD';
    await writeAudit(admin, { user_id: user.id, status: 'invalid_payload', error_code: code });
    return json(status, {
      error: image.reason === 'too_large' ? 'Image is too large' : 'Invalid scan payload',
      code,
    });
  }

  const { data: quotaData, error: quotaError } = await admin.rpc('check_and_increment_scan_quota', {
    p_user_id: user.id,
    p_hourly_limit: HOURLY_LIMIT,
    p_daily_limit: DAILY_LIMIT,
  });
  const quota = readQuota(quotaData);
  if (quotaError || !quota) {
    console.error('[scan-receipt-v2] quota check failed', quotaError?.message ?? 'empty quota');
    return json(500, { error: 'Scanner service not configured', code: 'CONFIG_ERROR' });
  }

  if (!quota.allowed) {
    await writeAudit(admin, {
      user_id: user.id,
      status: 'rate_limited',
      error_code: quota.reason ?? 'RATE_LIMITED',
    });
    return json(
      429,
      {
        error: 'Scan limit reached',
        code: 'RATE_LIMITED',
        retryAfterSeconds: quota.retry_after_seconds,
        reason: quota.reason,
      },
      { 'Retry-After': String(quota.retry_after_seconds) },
    );
  }

  const retryDeltaPence = readOptionalRetryDelta(payload);
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const upstream = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': anthropicKey!,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 2500,
        thinking: { type: 'between_tools' },
        system: RECEIPT_SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: image.mediaType,
                  data: image.imageBase64,
                },
              },
              ...(retryDeltaPence == null
                ? []
                : [{
                  type: 'text',
                  text: `The previous read missed the printed total by ${retryDeltaPence} minor units. Correct the integer amounts. Do not invent a covered date.`,
                }]),
            ],
          },
        ],
      }),
    });

    const latencyMs = Date.now() - started;
    const upstreamBody = await upstream.json().catch(() => null);

    if (!upstream.ok) {
      console.error('[scan-receipt-v2] upstream status', upstream.status);
      await writeAudit(admin, {
        user_id: user.id,
        status: 'upstream_error',
        model: MODEL,
        latency_ms: latencyMs,
        error_code: `anthropic_${upstream.status}`,
      });
      return json(502, { error: 'Receipt scan failed', code: 'UPSTREAM_ERROR' });
    }

    const parsed = parseModelReceipt(upstreamBody);
    if (!parsed) {
      await writeAudit(admin, {
        user_id: user.id,
        status: 'upstream_error',
        model: readModel(upstreamBody),
        input_tokens: readTokens(upstreamBody, 'input_tokens'),
        output_tokens: readTokens(upstreamBody, 'output_tokens'),
        latency_ms: latencyMs,
        error_code: 'INVALID_MODEL_JSON',
      });
      return json(502, { error: 'Receipt scan failed', code: 'UPSTREAM_ERROR' });
    }

    await writeAudit(admin, {
      user_id: user.id,
      status: 'success',
      model: readModel(upstreamBody) ?? MODEL,
      input_tokens: readTokens(upstreamBody, 'input_tokens'),
      output_tokens: readTokens(upstreamBody, 'output_tokens'),
      latency_ms: latencyMs,
    });

    return json(200, {
      receipt: parsed,
      quota: {
        hourlyRemaining: quota.hourly_remaining,
        dailyRemaining: quota.daily_remaining,
      },
    });
  } catch (error) {
    const latencyMs = Date.now() - started;
    if (isAbortError(error)) {
      console.error('[scan-receipt-v2] upstream timeout');
      await writeAudit(admin, {
        user_id: user.id,
        status: 'timeout',
        model: MODEL,
        latency_ms: latencyMs,
        error_code: 'UPSTREAM_TIMEOUT',
      });
      return json(504, { error: 'Receipt scan timed out', code: 'UPSTREAM_TIMEOUT' });
    }

    console.error('[scan-receipt-v2] upstream request failed');
    await writeAudit(admin, {
      user_id: user.id,
      status: 'upstream_error',
      model: MODEL,
      latency_ms: latencyMs,
      error_code: 'UPSTREAM_ERROR',
    });
    return json(502, { error: 'Receipt scan failed', code: 'UPSTREAM_ERROR' });
  } finally {
    clearTimeout(timer);
  }
});

function json(status: number, body: unknown, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
  });
}

function bearerToken(header: string | null): string | null {
  if (!header) return null;
  const match = header.match(/^Bearer\s+(\S+)/i);
  const token = match?.[1]?.trim();
  return token ? token : null;
}

function readImage(
  payload: unknown,
): { ok: true; imageBase64: string; mediaType: MediaType } | { ok: false; reason: 'invalid' | 'too_large' } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, reason: 'invalid' };
  }

  const record = payload as { imageBase64?: unknown; mediaType?: unknown };
  if (typeof record.imageBase64 !== 'string' || typeof record.mediaType !== 'string') {
    return { ok: false, reason: 'invalid' };
  }
  if (!MEDIA_TYPES.has(record.mediaType)) {
    return { ok: false, reason: 'invalid' };
  }
  if (record.imageBase64.length > MAX_IMAGE_BASE64_CHARS) {
    return { ok: false, reason: 'too_large' };
  }

  const imageBase64 = record.imageBase64.replace(/\s/g, '');
  if (!imageBase64 || imageBase64.length > MAX_IMAGE_BASE64_CHARS) {
    return { ok: false, reason: imageBase64.length > MAX_IMAGE_BASE64_CHARS ? 'too_large' : 'invalid' };
  }

  return { ok: true, imageBase64, mediaType: record.mediaType as MediaType };
}

function readQuota(value: unknown): QuotaDecision | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.allowed !== 'boolean') return null;
  return {
    allowed: row.allowed,
    reason: typeof row.reason === 'string' ? row.reason : null,
    retry_after_seconds: nonNegativeInt(row.retry_after_seconds),
    hourly_remaining: nonNegativeInt(row.hourly_remaining),
    daily_remaining: nonNegativeInt(row.daily_remaining),
  };
}

async function writeAudit(
  admin: SupabaseClient,
  row: {
    user_id: string;
    status: AuditStatus;
    model?: string | null;
    input_tokens?: number | null;
    output_tokens?: number | null;
    latency_ms?: number | null;
    error_code?: string | null;
  },
) {
  const { error } = await admin.from('receipt_scan_audit_logs').insert({
    user_id: row.user_id,
    status: row.status,
    model: row.model ?? null,
    input_tokens: row.input_tokens ?? null,
    output_tokens: row.output_tokens ?? null,
    latency_ms: row.latency_ms ?? null,
    error_code: row.error_code ?? null,
  });
  if (error) {
    console.error('[scan-receipt-v2] audit log failed', error.message);
  }
}

function parseModelReceipt(body: unknown): ScannedReceipt | null {
  const text = modelText(body);
  if (!text) return null;

  const stripped = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) return null;

  try {
    const parsed = JSON.parse(stripped.slice(start, end + 1)) as {
      merchant_name?: unknown;
      restaurantName?: unknown;
      restaurant_name?: unknown;
      website?: unknown;
      items?: unknown;
      line_items?: unknown;
      subtotal?: unknown;
      tax?: unknown;
      total?: unknown;
      printed_subtotal_pence?: unknown;
      printed_service_charge_pence?: unknown;
      printed_discount_pence?: unknown;
      printed_grand_total_pence?: unknown;
      currency?: unknown;
    };

    const fromLines = Array.isArray(parsed.line_items)
      ? parsed.line_items.flatMap((item) => {
          if (!item || typeof item !== 'object') return [];
          const record = item as {
            item_name?: unknown;
            printed_line_total_pence?: unknown;
            printed_qty?: unknown;
            category?: unknown;
          };
          const name = typeof record.item_name === 'string' ? record.item_name.trim() : '';
          const category = typeof record.category === 'string' ? record.category : '';
          if (!name || category === 'vat_info' || category === 'service_charge' || category === 'discount') return [];
          const pence = typeof record.printed_line_total_pence === 'number' ? record.printed_line_total_pence : Number.NaN;
          if (!Number.isFinite(pence)) return [];
          const quantity = typeof record.printed_qty === 'number' && Number.isInteger(record.printed_qty)
            ? Math.max(1, record.printed_qty)
            : 1;
          const lineMinor = Math.max(0, Math.round(pence));
          const unitMinor = Math.trunc(lineMinor / quantity);
          return [{ name, price: unitMinor / 100, quantity }];
        })
      : [];

    const legacyItems = Array.isArray(parsed.items)
      ? parsed.items.flatMap((item) => {
          if (!item || typeof item !== 'object') return [];
          const record = item as { name?: unknown; price?: unknown; quantity?: unknown };
          const name = typeof record.name === 'string' ? record.name.trim() : '';
          if (!name) return [];
          const quantity = typeof record.quantity === 'number' && Number.isFinite(record.quantity)
            ? Math.max(1, Math.round(record.quantity))
            : 1;
          return [{ name, price: asMoney(record.price), quantity }];
        })
      : [];

    const items = fromLines.length > 0 ? fromLines : legacyItems;
    const grandPence = typeof parsed.printed_grand_total_pence === 'number' ? parsed.printed_grand_total_pence : null;
    const subtotalPence = typeof parsed.printed_subtotal_pence === 'number' ? parsed.printed_subtotal_pence : null;
    const servicePence = typeof parsed.printed_service_charge_pence === 'number' ? parsed.printed_service_charge_pence : 0;

    return {
      merchant_name: readMerchantName(parsed),
      website: typeof parsed.website === 'string' && parsed.website.trim() ? parsed.website.trim() : null,
      items,
      subtotal: subtotalPence == null ? asMoney(parsed.subtotal) : Math.round(subtotalPence) / 100,
      tax: asMoney(parsed.tax),
      service: servicePence > 0 ? Math.round(servicePence) / 100 : undefined,
      total: grandPence == null ? asMoney(parsed.total) : Math.round(grandPence) / 100,
      extraction: Array.isArray(parsed.line_items) ? parsed : undefined,
    };
  } catch {
    return null;
  }
}

function modelText(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const content = (body as { content?: unknown }).content;
  if (!Array.isArray(content)) return null;
  const text = content
    .flatMap((block) => {
      if (!block || typeof block !== 'object') return [];
      const record = block as { type?: unknown; text?: unknown };
      return record.type === 'text' && typeof record.text === 'string' ? [record.text] : [];
    })
    .join('\n')
    .trim();
  return text || null;
}

function readModel(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const model = (body as { model?: unknown }).model;
  return typeof model === 'string' && model.trim() ? model.trim() : null;
}

function readTokens(body: unknown, field: 'input_tokens' | 'output_tokens'): number | null {
  if (!body || typeof body !== 'object') return null;
  const usage = (body as { usage?: unknown }).usage;
  if (!usage || typeof usage !== 'object') return null;
  const value = (usage as Record<string, unknown>)[field];
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.round(value));
}

function readMerchantName(parsed: { merchant_name?: unknown; restaurantName?: unknown; restaurant_name?: unknown }) {
  const raw = parsed.merchant_name ?? parsed.restaurantName ?? parsed.restaurant_name;
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (!name || name.toLowerCase() === 'null') return null;
  return name;
}

function asMoney(value: unknown) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.round(number * 100) / 100;
}

/** Absent or unusable retry hints are ignored so a normal scan body still works. */
function readOptionalRetryDelta(payload: unknown): number | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const value = (payload as { retryDeltaPence?: unknown }).retryDeltaPence;
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value === 0) return null;
  if (Math.abs(value) > 100_000_00) return null;
  return value;
}

function nonNegativeInt(value: unknown) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.max(0, Math.trunc(number));
}

function isAbortError(error: unknown) {
  return error instanceof Error && error.name === 'AbortError';
}

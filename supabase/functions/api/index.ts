/**
 * SAFRecords Transcript Portal — Backend API (Supabase Edge Function)
 * --------------------------------------------------------------------
 * Ported 1:1 from transcript-backend/server.js. Same routes, same JSON
 * shapes (camelCase in/out) — the frontend's src/api/client.js did not
 * need to change, only VITE_API_BASE_URL.
 *
 * Data now lives in Postgres (public.students / public.requests) instead
 * of a flat db.json file. All queries go through ctx.supabaseAdmin, which
 * bypasses RLS — the tables have RLS enabled with no policies, so this
 * function is the only way in.
 *
 * Auth: 'none' on every route, matching the original Express API, which
 * had no authentication of its own (Supabase auth on the frontend only
 * gates the student sign-up/sign-in flow, not these endpoints). Because
 * this function uses `auth: 'none'`, `verify_jwt = false` must be set for
 * it in supabase/config.toml, or the platform will reject every request
 * with 401 before it ever reaches this code.
 */
import { Hono } from 'npm:hono'
import { cors } from 'npm:hono/cors'
import { withSupabase } from 'npm:@supabase/server/adapters/hono'
import { nanoid } from 'npm:nanoid'

const app = new Hono().basePath('/api')

app.use(
  '*',
  cors({
    origin: '*',
    allowHeaders: ['Content-Type', 'Authorization', 'apikey'],
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  }),
)
app.use('*', withSupabase({ auth: 'none' }))

// ---------------------------------------------------------------------
// Row <-> JSON shape mapping (snake_case columns -> camelCase API shape)
// ---------------------------------------------------------------------
function toStudentJSON(row: any) {
  return {
    studentId: row.student_id,
    fullName: row.full_name,
    email: row.email,
    program: row.program,
  }
}

function toResultJSON(row: any) {
  return {
    id: row.id,
    studentId: row.student_id,
    courseCode: row.course_code,
    courseTitle: row.course_title,
    term: row.term,
    creditHours: Number(row.credit_hours),
    grade: row.grade,
    gradePoints: Number(row.grade_points),
  }
}

// GPA is the standard 5-point Nigerian university scale (A=5 ... F=0),
// credit-weighted: sum(gradePoints * creditHours) / sum(creditHours).
function summarizeResults(results: ReturnType<typeof toResultJSON>[]) {
  const totalCredits = results.reduce((sum, r) => sum + r.creditHours, 0)
  const qualityPoints = results.reduce((sum, r) => sum + r.creditHours * r.gradePoints, 0)
  const gpa = totalCredits > 0 ? qualityPoints / totalCredits : 0
  return {
    totalCredits,
    gpa: Math.round(gpa * 100) / 100,
    courseCount: results.length,
  }
}

function toRequestJSON(row: any) {
  return {
    id: row.id,
    studentId: row.student_id,
    studentName: row.student_name,
    email: row.email,
    program: row.program,
    termCompleted: row.term_completed,
    purpose: row.purpose,
    deliveryMethod: row.delivery_method,
    copies: row.copies,
    notes: row.notes,
    status: row.status,
    missingFields: row.missing_fields ?? [],
    holds: row.holds ?? [],
    reviewNote: row.review_note,
    reviewedBy: row.reviewed_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    trackingCode: row.tracking_code,
  }
}

// ---------------------------------------------------------------------
// Reason-for-Status Explainer (ported unchanged from server.js)
// ---------------------------------------------------------------------
const FIELD_LABELS: Record<string, string> = {
  studentId: 'Student ID',
  program: 'Program of study',
  termCompleted: 'Most recent completed term',
  purpose: 'Purpose of request',
  deliveryMethod: 'Delivery method',
  email: 'Contact email',
  holdBalance: 'Outstanding account balance',
  holdDiscipline: 'Disciplinary hold',
  holdAdvising: 'Missing advising sign-off',
}

function ruleBasedExplanation(request: any) {
  const { status, missingFields = [], holds = [], reviewNote } = request

  if (status === 'approved') {
    return {
      headline: 'Your transcript has been approved.',
      detail:
        'The registrar verified your record and there are no outstanding holds. Your PDF is ready to download.',
      nextSteps: [
        'Download the PDF from the request card.',
        'Share the file directly — it carries a verifiable record ID.',
      ],
      tone: 'positive',
    }
  }

  if (status === 'declined') {
    const holdText = holds.length
      ? `This is due to: ${holds.map((h: string) => FIELD_LABELS[h] || h).join(', ')}.`
      : reviewNote || 'The registrar found an issue with this request that needs to be resolved first.'
    return {
      headline: 'Your request was declined.',
      detail: holdText,
      nextSteps: holds.includes('holdBalance')
        ? ['Clear your outstanding balance with Student Accounts.', 'Resubmit the request once your account shows a zero balance.']
        : holds.includes('holdDiscipline')
        ? ['Contact the Dean of Students office to resolve the disciplinary hold.', 'Resubmit once the office confirms the hold is lifted.']
        : ["Contact the Registrar's Office for the specific reason.", 'Correct the issue and submit a new request.'],
      tone: 'negative',
    }
  }

  if (missingFields.length > 0) {
    return {
      headline: 'Your request is pending — some information is missing.',
      detail: `We still need: ${missingFields.map((f: string) => FIELD_LABELS[f] || f).join(', ')}.`,
      nextSteps: ['Open the request and complete the missing fields.', 'Resubmit — review typically takes 2–3 business days.'],
      tone: 'warning',
    }
  }

  if (holds.length > 0) {
    return {
      headline: 'Your request is pending review of an account hold.',
      detail: `We found a hold on your account: ${holds.map((h: string) => FIELD_LABELS[h] || h).join(', ')}. The registrar is confirming whether it blocks release.`,
      nextSteps: ['Check your account balance or advising status.', 'Resolving it before review speeds up approval.'],
      tone: 'warning',
    }
  }

  return {
    headline: 'Your request is in the queue.',
    detail: 'Everything looks complete. It is waiting for a registrar to review and approve it.',
    nextSteps: ['No action needed — average turnaround is 2–3 business days.', 'You will see the status update here automatically.'],
    tone: 'neutral',
  }
}

function buildExplainerPrompt(request: any) {
  return `You are the Reason-for-Status Explainer for a university registrar's office.
Given this transcript request (JSON), write a short, plain-language explanation of
its current status and 2 concrete next steps for the student. Respond ONLY with JSON
in the shape: {"headline": string, "detail": string, "nextSteps": string[], "tone": "positive"|"negative"|"warning"|"neutral"}.

Request: ${JSON.stringify(request)}`
}

function extractText(apiResponse: any) {
  const block = (apiResponse.content || []).find((c: any) => c.type === 'text')
  return block ? block.text : '{}'
}

async function aiExplanation(request: any) {
  const apiKey = Deno.env.get('AI_API_KEY')
  const apiUrl = Deno.env.get('AI_API_URL')

  if (!apiKey || !apiUrl) {
    return { explanation: ruleBasedExplanation(request), mode: 'rule-based' }
  }

  try {
    const prompt = buildExplainerPrompt(request)
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: Deno.env.get('AI_MODEL') || 'text-generation-default',
        max_tokens: 300,
        messages: [{ role: 'user', content: prompt }],
      }),
    })

    if (!response.ok) throw new Error(`AI API responded ${response.status}`)
    const data = await response.json()
    const text = extractText(data)
    const parsed = JSON.parse(text)

    return {
      explanation: {
        headline: parsed.headline,
        detail: parsed.detail,
        nextSteps: parsed.nextSteps || [],
        tone: parsed.tone || ruleBasedExplanation(request).tone,
      },
      mode: 'ai',
    }
  } catch (err) {
    console.warn('AI explainer unavailable, falling back to rule-based:', (err as Error).message)
    return { explanation: ruleBasedExplanation(request), mode: 'rule-based' }
  }
}

// ---------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------
app.get('/health', (c) => c.json({ ok: true, time: new Date().toISOString() }))

// ---- Students ----
app.get('/students', async (c) => {
  const { supabaseAdmin } = c.var.supabaseContext
  const { data, error } = await supabaseAdmin.from('students').select('*').order('student_id')
  if (error) return c.json({ error: error.message }, 500)
  return c.json(data.map(toStudentJSON))
})

app.get('/students/:studentId', async (c) => {
  const { supabaseAdmin } = c.var.supabaseContext
  const { data, error } = await supabaseAdmin
    .from('students')
    .select('*')
    .eq('student_id', c.req.param('studentId'))
    .maybeSingle()
  if (error) return c.json({ error: error.message }, 500)
  if (!data) return c.json({ error: 'Student not found' }, 404)
  return c.json(toStudentJSON(data))
})

app.patch('/students/:studentId', async (c) => {
  const studentId = c.req.param('studentId')
  const { supabaseAdmin } = c.var.supabaseContext
  const body = await c.req.json().catch(() => ({}))

  const patch: Record<string, unknown> = {}
  if (typeof body.fullName === 'string') {
    const trimmed = body.fullName.trim()
    if (!trimmed) return c.json({ error: 'fullName cannot be empty' }, 400)
    patch.full_name = trimmed
  }
  if (typeof body.program === 'string' && body.program.trim()) {
    patch.program = body.program.trim()
  }

  if (Object.keys(patch).length === 0) {
    return c.json({ error: 'No editable fields provided' }, 400)
  }

  const { data, error } = await supabaseAdmin
    .from('students')
    .update(patch)
    .eq('student_id', studentId)
    .select()
    .maybeSingle()
  if (error) return c.json({ error: error.message }, 500)
  if (!data) return c.json({ error: 'Student not found' }, 404)
  return c.json(toStudentJSON(data))
})

// ---- Academic results (course grades) ----
// Powers the actual grades table on the downloadable transcript PDF —
// student-facing, so this only ever needs a studentId, never a request id.
app.get('/students/:studentId/results', async (c) => {
  const studentId = c.req.param('studentId')
  const { supabaseAdmin } = c.var.supabaseContext

  const student = await supabaseAdmin
    .from('students')
    .select('student_id')
    .eq('student_id', studentId)
    .maybeSingle()
  if (student.error) return c.json({ error: student.error.message }, 500)
  if (!student.data) return c.json({ error: 'Student not found' }, 404)

  const { data, error } = await supabaseAdmin
    .from('results')
    .select('*')
    .eq('student_id', studentId)
    .order('term')
    .order('course_code')
  if (error) return c.json({ error: error.message }, 500)

  const results = data.map(toResultJSON)
  return c.json({ results, summary: summarizeResults(results) })
})

// ---- Requests ----
app.get('/requests', async (c) => {
  const { supabaseAdmin } = c.var.supabaseContext
  let query = supabaseAdmin.from('requests').select('*').order('id')
  const studentId = c.req.query('studentId')
  const status = c.req.query('status')
  if (studentId) query = query.eq('student_id', studentId)
  if (status) query = query.eq('status', status)
  const { data, error } = await query
  if (error) return c.json({ error: error.message }, 500)
  return c.json(data.map(toRequestJSON))
})

app.get('/requests/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const { supabaseAdmin } = c.var.supabaseContext
  const { data, error } = await supabaseAdmin.from('requests').select('*').eq('id', id).maybeSingle()
  if (error) return c.json({ error: error.message }, 500)
  if (!data) return c.json({ error: 'Request not found' }, 404)
  return c.json(toRequestJSON(data))
})

app.post('/requests', async (c) => {
  const { supabaseAdmin } = c.var.supabaseContext
  const body = await c.req.json().catch(() => ({}))

  const requiredFields = ['studentId', 'studentName', 'program', 'termCompleted', 'purpose', 'deliveryMethod']
  const missingFields = requiredFields.filter((f) => !body[f] || String(body[f]).trim() === '')

  const row = {
    student_id: body.studentId,
    student_name: body.studentName,
    email: body.email || '',
    program: body.program,
    term_completed: body.termCompleted,
    purpose: body.purpose,
    delivery_method: body.deliveryMethod,
    copies: Number(body.copies) || 1,
    notes: body.notes || '',
    status: 'pending',
    missing_fields: missingFields,
    holds: [],
    review_note: '',
    reviewed_by: '',
    tracking_code: nanoid(8).toUpperCase(),
  }

  const { data, error } = await supabaseAdmin.from('requests').insert(row).select().single()
  if (error) return c.json({ error: error.message }, 500)
  return c.json(toRequestJSON(data), 201)
})

app.patch('/requests/:id/status', async (c) => {
  const id = Number(c.req.param('id'))
  const { supabaseAdmin } = c.var.supabaseContext
  const body = await c.req.json().catch(() => ({}))
  const { status, reviewedBy, reviewNote, holds } = body

  if (!['approved', 'declined', 'pending'].includes(status)) {
    return c.json({ error: 'Invalid status value' }, 400)
  }

  const patch: Record<string, unknown> = { status, updated_at: new Date().toISOString() }
  if (reviewedBy) patch.reviewed_by = reviewedBy
  if (reviewNote) patch.review_note = reviewNote
  if (Array.isArray(holds)) patch.holds = holds

  const { data, error } = await supabaseAdmin.from('requests').update(patch).eq('id', id).select().maybeSingle()
  if (error) return c.json({ error: error.message }, 500)
  if (!data) return c.json({ error: 'Request not found' }, 404)
  return c.json(toRequestJSON(data))
})

app.delete('/requests/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const { supabaseAdmin } = c.var.supabaseContext
  const { data, error } = await supabaseAdmin.from('requests').delete().eq('id', id).select().maybeSingle()
  if (error) return c.json({ error: error.message }, 500)
  if (!data) return c.json({ error: 'Request not found' }, 404)
  return c.body(null, 204)
})

// ---- Reason-for-Status Explainer ----
app.get('/explain/:id', async (c) => {
  const id = Number(c.req.param('id'))
  const { supabaseAdmin } = c.var.supabaseContext
  const { data, error } = await supabaseAdmin.from('requests').select('*').eq('id', id).maybeSingle()
  if (error) return c.json({ error: error.message }, 500)
  if (!data) return c.json({ error: 'Request not found' }, 404)

  const result = await aiExplanation(toRequestJSON(data))
  return c.json(result)
})

export default { fetch: app.fetch }
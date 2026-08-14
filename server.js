/**
 * SAFRecords Transcript Portal — Backend API
 * ------------------------------------------
 * A small Express server that stands in for the university's records
 * system. Data is persisted to a flat db.json file (no external database
 * required), which keeps the demo self-contained while still exercising
 * real HTTP requests from the React frontend via Axios.
 *
 * Run:
 *   npm install
 *   npm start        (or: npm run dev, for auto-reload with nodemon)
 *
 * The server listens on PORT (default 4000). The Vite dev server proxies
 * /api/* requests here (see transcript-portal/vite.config.js).
 */

const express = require('express')
const cors = require('cors')
const morgan = require('morgan')
const fs = require('fs')
const path = require('path')
const { nanoid } = require('nanoid')

const DB_PATH = path.join(__dirname, 'db.json')
const PORT = process.env.PORT || 4000

const app = express()
app.use(cors())
app.use(express.json())
app.use(morgan('dev'))

// ---------------------------------------------------------------------
// Tiny file-backed "database" helpers
// ---------------------------------------------------------------------
function readDB() {
  const raw = fs.readFileSync(DB_PATH, 'utf-8')
  return JSON.parse(raw)
}

function writeDB(data) {
  fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2))
}

function nextRequestId(requests) {
  return requests.reduce((max, r) => Math.max(max, r.id), 0) + 1
}

// ---------------------------------------------------------------------
// Reason-for-Status Explainer engine
// ---------------------------------------------------------------------
// Two implementation options, per the project brief:
//   1. Rule-based (default, always available, zero external dependency)
//   2. API-integrated (optional) — if AI_API_KEY is set in the
//      environment, personalize the explanation via an AI Text
//      Generation API call. Falls back to rule-based on any failure so
//      the feature never breaks the demo.
const FIELD_LABELS = {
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

function ruleBasedExplanation(request) {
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
      ? `This is due to: ${holds.map((h) => FIELD_LABELS[h] || h).join(', ')}.`
      : reviewNote || 'The registrar found an issue with this request that needs to be resolved first.'
    return {
      headline: 'Your request was declined.',
      detail: holdText,
      nextSteps: holds.includes('holdBalance')
        ? ['Clear your outstanding balance with Student Accounts.', 'Resubmit the request once your account shows a zero balance.']
        : holds.includes('holdDiscipline')
        ? ["Contact the Dean of Students office to resolve the disciplinary hold.", 'Resubmit once the office confirms the hold is lifted.']
        : ["Contact the Registrar's Office for the specific reason.", 'Correct the issue and submit a new request.'],
      tone: 'negative',
    }
  }

  if (missingFields.length > 0) {
    return {
      headline: 'Your request is pending — some information is missing.',
      detail: `We still need: ${missingFields.map((f) => FIELD_LABELS[f] || f).join(', ')}.`,
      nextSteps: ['Open the request and complete the missing fields.', 'Resubmit — review typically takes 2–3 business days.'],
      tone: 'warning',
    }
  }

  if (holds.length > 0) {
    return {
      headline: 'Your request is pending review of an account hold.',
      detail: `We found a hold on your account: ${holds.map((h) => FIELD_LABELS[h] || h).join(', ')}. The registrar is confirming whether it blocks release.`,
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

// Option 2: API-integrated personalization. Wire up any AI Text
// Generation API here (e.g. set AI_API_KEY + AI_API_URL). If the call
// fails or no key is configured, we transparently fall back to the
// rule-based explanation above.
async function aiExplanation(request) {
  const apiKey = process.env.AI_API_KEY
  const apiUrl = process.env.AI_API_URL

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
        model: process.env.AI_MODEL || 'text-generation-default',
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
    console.warn('AI explainer unavailable, falling back to rule-based:', err.message)
    return { explanation: ruleBasedExplanation(request), mode: 'rule-based' }
  }
}

function buildExplainerPrompt(request) {
  return `You are the Reason-for-Status Explainer for a university registrar's office.
Given this transcript request (JSON), write a short, plain-language explanation of
its current status and 2 concrete next steps for the student. Respond ONLY with JSON
in the shape: {"headline": string, "detail": string, "nextSteps": string[], "tone": "positive"|"negative"|"warning"|"neutral"}.

Request: ${JSON.stringify(request)}`
}

function extractText(apiResponse) {
  const block = (apiResponse.content || []).find((c) => c.type === 'text')
  return block ? block.text : '{}'
}

// ---------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------
app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }))

// Students
app.get('/api/students', (req, res) => {
  const { students } = readDB()
  res.json(students)
})

app.get('/api/students/:studentId', (req, res) => {
  const { students } = readDB()
  const student = students.find((s) => s.studentId === req.params.studentId)
  if (!student) return res.status(404).json({ error: 'Student not found' })
  res.json(student)
})

app.patch('/api/students/:studentId', (req, res) => {
  const db = readDB()
  const student = db.students.find((s) => s.studentId === req.params.studentId)
  if (!student) return res.status(404).json({ error: 'Student not found' })

  const body = req.body || {}
  if (typeof body.fullName === 'string') {
    const trimmed = body.fullName.trim()
    if (!trimmed) return res.status(400).json({ error: 'fullName cannot be empty' })
    student.fullName = trimmed
  }
  if (typeof body.program === 'string' && body.program.trim()) {
    student.program = body.program.trim()
  }

  writeDB(db)
  res.json(student)
})

// Requests
app.get('/api/requests', (req, res) => {
  const { requests } = readDB()
  const { studentId, status } = req.query
  let result = requests
  if (studentId) result = result.filter((r) => r.studentId === studentId)
  if (status) result = result.filter((r) => r.status === status)
  res.json(result)
})

app.get('/api/requests/:id', (req, res) => {
  const { requests } = readDB()
  const request = requests.find((r) => r.id === Number(req.params.id))
  if (!request) return res.status(404).json({ error: 'Request not found' })
  res.json(request)
})

app.post('/api/requests', (req, res) => {
  const db = readDB()
  const body = req.body || {}

  const requiredFields = ['studentId', 'studentName', 'program', 'termCompleted', 'purpose', 'deliveryMethod']
  const missingFields = requiredFields.filter((f) => !body[f] || String(body[f]).trim() === '')

  const newRequest = {
    id: nextRequestId(db.requests),
    studentId: body.studentId,
    studentName: body.studentName,
    email: body.email || '',
    program: body.program,
    termCompleted: body.termCompleted,
    purpose: body.purpose,
    deliveryMethod: body.deliveryMethod,
    copies: Number(body.copies) || 1,
    notes: body.notes || '',
    status: missingFields.length > 0 ? 'pending' : 'pending',
    missingFields,
    holds: [],
    reviewNote: '',
    reviewedBy: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    trackingCode: nanoid(8).toUpperCase(),
  }

  db.requests.push(newRequest)
  writeDB(db)
  res.status(201).json(newRequest)
})

app.patch('/api/requests/:id/status', (req, res) => {
  const db = readDB()
  const request = db.requests.find((r) => r.id === Number(req.params.id))
  if (!request) return res.status(404).json({ error: 'Request not found' })

  const { status, reviewedBy, reviewNote, holds } = req.body || {}
  if (!['approved', 'declined', 'pending'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status value' })
  }

  request.status = status
  request.reviewedBy = reviewedBy || request.reviewedBy
  request.reviewNote = reviewNote || request.reviewNote
  if (Array.isArray(holds)) request.holds = holds
  request.updatedAt = new Date().toISOString()

  writeDB(db)
  res.json(request)
})

app.delete('/api/requests/:id', (req, res) => {
  const db = readDB()
  const before = db.requests.length
  db.requests = db.requests.filter((r) => r.id !== Number(req.params.id))
  if (db.requests.length === before) return res.status(404).json({ error: 'Request not found' })
  writeDB(db)
  res.status(204).end()
})

// Reason-for-Status Explainer
app.get('/api/explain/:id', async (req, res) => {
  const { requests } = readDB()
  const request = requests.find((r) => r.id === Number(req.params.id))
  if (!request) return res.status(404).json({ error: 'Request not found' })

  const result = await aiExplanation(request)
  res.json(result)
})

app.listen(PORT, () => {
  console.log(`SAFRecords backend listening on http://localhost:${PORT}`)
  console.log(`Try: curl http://localhost:${PORT}/api/requests`)
})
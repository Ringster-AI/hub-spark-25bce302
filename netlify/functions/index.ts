import express from 'express'
import cors from 'cors'
import { ElevenLabsAPI } from './services/elevenlabs'
import dotenv from 'dotenv'
import { authenticateRequest } from './utils/auth'
import { callerMayUseVoice } from './utils/voice-allowlist'

dotenv.config()

const app = express()
const port = process.env.PORT || 3001

// Simpler CORS configuration
app.use(cors({
  origin: 'http://localhost:8080',
  credentials: true,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}))

app.use(express.json())

// Initialize ElevenLabs API with your API key
const elevenLabs = new ElevenLabsAPI(process.env.ELEVENLABS_API_KEY!)

// Every endpoint here spends paid voice credits, so a signed-in user is required.
app.use('/api', async (req, res, next) => {
  if (req.method === 'OPTIONS') return next()
  const auth = await authenticateRequest(req.headers.authorization)
  if (auth.error || !auth.user) {
    return res.status(401).json({ error: 'Authentication required' })
  }
  res.locals.userId = auth.user.id
  next()
})

// Endpoint to generate and stream audio
app.post('/api/text-to-speech', async (req, res) => {
  try {
    const { text, voiceId } = req.body

    if (typeof text !== 'string' || typeof voiceId !== 'string' || !text.trim() || !/^[A-Za-z0-9]{1,64}$/.test(voiceId)) {
      return res.status(400).json({ error: 'Missing required parameters' })
    }
    if (text.length > 1000) {
      return res.status(400).json({ error: 'Text is too long' })
    }

    if (!(await callerMayUseVoice(res.locals.userId, voiceId))) {
      return res.status(403).json({ error: 'This voice is not available for your account' })
    }

    // Get the audio stream from ElevenLabs
    const audioStream = await elevenLabs.textToSpeech(text, voiceId)

    // Set appropriate headers
    res.setHeader('Content-Type', 'audio/mpeg')
    res.setHeader('Transfer-Encoding', 'chunked')

    // Pipe the audio stream to the response
    audioStream.pipe(res)
  } catch (error) {
    console.error('Text-to-speech error:', error)
    res.status(500).json({ error: 'Failed to generate speech' })
  }
})

// Endpoint to fetch available voices
app.get('/api/voices', async (_req, res) => {
  try {
    const voices = await elevenLabs.getVoices()
    res.json(voices)
  } catch (error) {
    console.error('Error fetching voices:', error)
    res.status(500).json({ error: 'Failed to fetch voices' })
  }
})

app.listen(port, () => {
  console.log(`Server running on port ${port}`)
}) 
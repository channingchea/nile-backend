require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { AccessToken, RoomServiceClient } = require('livekit-server-sdk');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
app.use(express.json());

// ─── Validate environment ────────────────────────────────────────────────────

const {
  LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET,
  SUPABASE_URL, SUPABASE_SERVICE_KEY,
  PORT = 3000,
} = process.env;

if (!LIVEKIT_URL || !LIVEKIT_API_KEY || !LIVEKIT_API_SECRET) {
  console.error('❌  Missing LiveKit credentials. Copy .env.example to .env and fill in your values.');
  process.exit(1);
}

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error('❌  Missing Supabase credentials. Add SUPABASE_URL and SUPABASE_SERVICE_KEY to .env');
  process.exit(1);
}

// ─── Supabase client (service role — bypasses RLS for server-side checks) ───

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

// ─── LiveKit room service client ─────────────────────────────────────────────

const roomService = new RoomServiceClient(LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET);

// ─── Helper: build an access token ───────────────────────────────────────────

function buildToken({ identity, name, roomName, canPublish, canSubscribe, metadata }) {
  const token = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
    identity,
    name,
    metadata,
  });

  token.addGrant({
    roomJoin: true,
    room: roomName,
    canPublish,
    canSubscribe,
    canPublishData: canPublish, // allow data channel messages for publishers
  });

  return token.toJwt();
}

// ─── Routes ───────────────────────────────────────────────────────────────────

/**
 * POST /api/create-event
 *
 * Creates a new LiveKit room for a streaming event.
 *
 * Body: { eventId: string, eventName: string }
 * Response: { roomName: string, eventName: string }
 */
app.post('/api/create-event', async (req, res) => {
  const { eventId, eventName } = req.body;

  if (!eventId || !eventName) {
    return res.status(400).json({ error: 'eventId and eventName are required' });
  }

  const roomName = `nile-event-${eventId}`;

  try {
    await roomService.createRoom({
      name: roomName,
      // Automatically close the room after 30 minutes of no participants
      emptyTimeout: 1800,
      // Max 50 publishers (cameras) + unlimited viewers
      maxParticipants: 1050,
      metadata: JSON.stringify({ eventName, eventId }),
    });

    console.log(`✅  Created room: ${roomName}`);
    res.json({ roomName, eventName });
  } catch (err) {
    console.error('Failed to create room:', err);
    res.status(500).json({ error: 'Failed to create event' });
  }
});

/**
 * POST /api/camera-token
 *
 * Issues a token for a camera device (publisher).
 * The device can publish video/audio but cannot subscribe to other tracks.
 *
 * Body: { eventId: string, cameraId: string, cameraName: string }
 * Response: { token: string, wsUrl: string }
 */
app.post('/api/camera-token', async (req, res) => {
  const { eventId, cameraId, cameraName } = req.body;

  if (!eventId || !cameraId || !cameraName) {
    return res.status(400).json({ error: 'eventId, cameraId, and cameraName are required' });
  }

  const roomName = `nile-event-${eventId}`;

  // First camera to join becomes master audio by default
  let isMasterAudio = false;
  try {
    const participants = await roomService.listParticipants(roomName);
    const existingCameras = participants.filter((p) => {
      try { return JSON.parse(p.metadata || '{}').role === 'camera'; } catch { return false; }
    });
    isMasterAudio = existingCameras.length === 0;
  } catch {
    // Room may not exist yet — treat this as the first camera
    isMasterAudio = true;
  }

  try {
    const token = await buildToken({
      identity: `camera-${cameraId}`,
      name: cameraName,
      roomName,
      canPublish: true,
      canSubscribe: false,
      metadata: JSON.stringify({ role: 'camera', cameraId, cameraName, isMasterAudio }),
    });

    console.log(`📷  Issued camera token: ${cameraName} → ${roomName} (masterAudio: ${isMasterAudio})`);
    res.json({ token, wsUrl: LIVEKIT_URL, isMasterAudio });
  } catch (err) {
    console.error('Failed to issue camera token:', err);
    res.status(500).json({ error: 'Failed to generate camera token' });
  }
});

/**
 * POST /api/viewer-token
 *
 * Issues a LiveKit token for a viewer after verifying event access.
 * - Free events (price IS NULL or 0): any authenticated user may join.
 * - Paid events (price > 0): user must have a tickets row with status = 'paid'.
 *
 * Body: { eventId: string, userId: string }
 * Response: { token: string, wsUrl: string }
 */
app.post('/api/viewer-token', async (req, res) => {
  const { eventId, userId } = req.body;

  if (!eventId || !userId) {
    return res.status(400).json({ error: 'eventId and userId are required' });
  }

  try {
    // 1. Fetch the event + any ticket for this user in one query
    const { data: event, error: eventError } = await supabase
      .from('events')
      .select('id, status, livekit_room, price, tickets!left(status)')
      .eq('id', eventId)
      .eq('tickets.user_id', userId)
      .single();

    if (eventError || !event) {
      return res.status(404).json({ error: 'Event not found' });
    }

    // 2. Event must be live
    if (event.status !== 'live') {
      return res.status(403).json({ error: 'Event is not currently live' });
    }

    // 3. Paid events require a valid ticket
    if (event.price > 0) {
      const ticket = event.tickets?.[0];
      if (!ticket || ticket.status !== 'paid') {
        console.log(`🚫  Access denied — no valid ticket: user=${userId} event=${eventId}`);
        return res.status(403).json({ error: 'A valid ticket is required to join this event' });
      }
    }

    // 4. All checks passed — issue the LiveKit token
    const roomName = event.livekit_room || `nile-event-${eventId}`;
    const token = buildToken({
      identity: `viewer-${userId}`,
      name: `Viewer ${userId}`,
      roomName,
      canPublish: false,
      canSubscribe: true,
      metadata: JSON.stringify({ role: 'viewer', userId }),
    });

    console.log(`👁  Issued viewer token: user=${userId} → ${roomName}`);
    res.json({ token, wsUrl: LIVEKIT_URL });
  } catch (err) {
    console.error('Failed to issue viewer token:', err);
    res.status(500).json({ error: 'Failed to generate viewer token' });
  }
});

/**
 * POST /api/set-master-audio
 *
 * Designates one camera as the master audio source.
 * Updates participant metadata in the room so all clients are notified.
 *
 * Body: { eventId: string, cameraIdentity: string }
 * Response: { success: true }
 */
app.post('/api/set-master-audio', async (req, res) => {
  const { eventId, cameraIdentity } = req.body;

  if (!eventId || !cameraIdentity) {
    return res.status(400).json({ error: 'eventId and cameraIdentity are required' });
  }

  const roomName = `nile-event-${eventId}`;

  try {
    const participants = await roomService.listParticipants(roomName);

    await Promise.all(
      participants.map(async (p) => {
        let meta;
        try { meta = JSON.parse(p.metadata || '{}'); } catch { return; }
        if (meta.role !== 'camera') return;

        const updated = { ...meta, isMasterAudio: p.identity === cameraIdentity };
        await roomService.updateParticipant(roomName, p.identity, {
          metadata: JSON.stringify(updated),
        });
      }),
    );

    console.log(`🎚️  Master audio → ${cameraIdentity} in ${roomName}`);
    res.json({ success: true });
  } catch (err) {
    console.error('Failed to set master audio:', err);
    res.status(500).json({ error: 'Failed to set master audio' });
  }
});

/**
 * POST /api/audio-token
 *
 * Issues a token for a master audio publisher (audio-only, no video).
 * Connect a mixer or sound board to this device and stream audio to all viewers.
 * Viewers will automatically prefer this track over per-camera audio.
 *
 * Body: { eventId: string }
 * Response: { token: string, wsUrl: string }
 */
app.post('/api/audio-token', async (req, res) => {
  const { eventId } = req.body;

  if (!eventId) {
    return res.status(400).json({ error: 'eventId is required' });
  }

  const roomName = `nile-event-${eventId}`;

  try {
    const token = await buildToken({
      identity: `master-audio-${eventId}`,
      name: 'Master Audio',
      roomName,
      canPublish: true,
      canSubscribe: false,
      metadata: JSON.stringify({ role: 'master-audio' }),
    });

    console.log(`🎚️  Issued master audio token → ${roomName}`);
    res.json({ token, wsUrl: LIVEKIT_URL });
  } catch (err) {
    console.error('Failed to issue audio token:', err);
    res.status(500).json({ error: 'Failed to generate audio token' });
  }
});

/**
 * GET /api/event/:eventId/cameras
 *
 * Lists all active camera participants in a room.
 * Useful for the viewer UI to know how many angles are available.
 *
 * Response: { cameras: [{ identity, name, cameraName }] }
 */
app.get('/api/event/:eventId/cameras', async (req, res) => {
  const { eventId } = req.params;
  const roomName = `nile-event-${eventId}`;

  try {
    const participants = await roomService.listParticipants(roomName);

    const cameras = participants
      .filter((p) => {
        try {
          const meta = JSON.parse(p.metadata || '{}');
          return meta.role === 'camera';
        } catch {
          return false;
        }
      })
      .map((p) => {
        const meta = JSON.parse(p.metadata || '{}');
        return {
          identity: p.identity,
          name: p.name,
          cameraName: meta.cameraName,
          cameraId: meta.cameraId,
        };
      });

    res.json({ cameras });
  } catch (err) {
    console.error('Failed to list cameras:', err);
    res.status(500).json({ error: 'Failed to list cameras' });
  }
});

// ─── Health check ─────────────────────────────────────────────────────────────

app.get('/health', (req, res) => res.json({ status: 'ok' }));

// ─── Start server ─────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`🎬  Nile backend running on http://localhost:${PORT}`);
});

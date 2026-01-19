const express = require('express');
const cors = require('cors');
const multer = require('multer');
const axios = require('axios');
const admin = require('firebase-admin');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const FormData = require('form-data');
const { authenticateUser } = require('./middleware/auth');

const app = express();
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, os.tmpdir()),
  filename: (req, file, cb) => {
    const safeName = file.originalname ? file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_') : 'upload';
    cb(null, `${Date.now()}-${Math.random().toString(16).slice(2)}-${safeName}`);
  }
});
const upload = multer({ storage });

app.use(cors());
app.use(express.json());

let serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!serviceAccountJson) {
  const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH
    || path.join(__dirname, 'keys', 'firebase-service-account.json');
  if (fs.existsSync(serviceAccountPath)) {
    serviceAccountJson = fs.readFileSync(serviceAccountPath, 'utf8');
  }
}
if (!serviceAccountJson) {
  throw new Error('Missing Firebase service account. Set FIREBASE_SERVICE_ACCOUNT or provide keys/firebase-service-account.json.');
}

admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(serviceAccountJson))
});

async function getUserProfile(uid) {
  const snap = await admin.firestore().collection('users').doc(uid).get();
  return snap.exists ? snap.data() : {};
}

async function deductCredits(uid, amount, profile) {
  const plan = profile?.plan || 'free';
  if (plan === 'pro') {
    return { ok: true, current: null, unlimited: true };
  }

  const creditsRef = admin.firestore().collection('credits').doc(uid);
  return admin.firestore().runTransaction(async (transaction) => {
    const snap = await transaction.get(creditsRef);
    const current = snap.exists ? Number(snap.data().current || 0) : 0;
    if (current < amount) {
      return { ok: false, error: 'Insufficient credits', current };
    }
    const next = current - amount;
    transaction.set(
      creditsRef,
      { current: next, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );
    return { ok: true, current: next };
  });
}

function hashApiKey(key) {
  return crypto.createHash('sha256').update(key).digest('hex');
}

async function authenticateApiKey(req, res, next) {
  const apiKey = req.header('x-api-key') || req.header('X-API-Key');
  if (!apiKey) {
    return res.status(401).json({ ok: false, error: 'Missing API key' });
  }

  try {
    const keyHash = hashApiKey(apiKey);
    const keySnap = await admin.firestore().collection('apiKeys').doc(keyHash).get();
    if (!keySnap.exists || keySnap.data().active !== true) {
      return res.status(401).json({ ok: false, error: 'Invalid API key' });
    }

    const { uid } = keySnap.data();
    const profile = await getUserProfile(uid);
    if (profile.plan !== 'pro' || profile.developerMode !== true) {
      return res.status(403).json({ ok: false, error: 'Developer mode required' });
    }

    req.apiUser = { uid };
    return next();
  } catch (error) {
    return res.status(500).json({ ok: false, error: 'Failed to authenticate API key' });
  }
}

async function forwardToPython(req, res, filePath) {
  const pythonBase = process.env.PYTHON_API_URL || 'http://localhost:5000';
  const formData = new FormData();
  formData.append('file', fs.createReadStream(filePath), {
    filename: req.file.originalname || 'upload',
    contentType: req.file.mimetype || 'application/octet-stream'
  });
  if (req.body?.tool) {
    formData.append('tool', req.body.tool);
  }
  if (req.body?.options) {
    formData.append('options', req.body.options);
  }

  const response = await axios.post(`${pythonBase}/convert`, formData, {
    headers: formData.getHeaders(),
    responseType: 'stream',
    validateStatus: () => true
  });

  if (response.status >= 400) {
    let errorText = '';
    response.data.on('data', (chunk) => {
      errorText += chunk.toString();
    });
    response.data.on('end', () => {
      res.status(response.status).json({ ok: false, error: 'Conversion failed', details: errorText });
    });
    return;
  }

  if (response.headers['content-type']) {
    res.setHeader('Content-Type', response.headers['content-type']);
  }
  if (response.headers['content-disposition']) {
    res.setHeader('Content-Disposition', response.headers['content-disposition']);
  }

  response.data.pipe(res);
}

app.get('/ping', (req, res) => {
  res.json({ ok: true, message: 'pong' });
});

app.get('/developer/profile', authenticateUser, async (req, res) => {
  try {
    const profile = await getUserProfile(req.user.uid);
    return res.json({
      ok: true,
      plan: profile.plan || 'free',
      developerMode: profile.developerMode === true
    });
  } catch (error) {
    return res.status(500).json({ ok: false, error: 'Failed to load developer profile' });
  }
});

app.post('/developer/mode', authenticateUser, async (req, res) => {
  const enabled = req.body?.enabled === true;
  try {
    const profile = await getUserProfile(req.user.uid);
    if ((profile.plan || 'free') !== 'pro') {
      return res.status(403).json({ ok: false, error: 'Pro plan required' });
    }
    await admin.firestore().collection('users').doc(req.user.uid).set({
      developerMode: enabled,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return res.json({ ok: true, developerMode: enabled });
  } catch (error) {
    return res.status(500).json({ ok: false, error: 'Failed to update developer mode' });
  }
});

app.get('/api-keys', authenticateUser, async (req, res) => {
  try {
    const profile = await getUserProfile(req.user.uid);
    if ((profile.plan || 'free') !== 'pro' || profile.developerMode !== true) {
      return res.status(403).json({ ok: false, error: 'Developer mode required' });
    }
    const snap = await admin.firestore().collection('apiKeys')
      .where('uid', '==', req.user.uid)
      .where('active', '==', true)
      .get();
    const keys = snap.docs.map((docSnap) => {
      const data = docSnap.data();
      return {
        id: docSnap.id,
        last4: data.last4,
        createdAt: data.createdAt || null
      };
    });
    return res.json({ ok: true, keys });
  } catch (error) {
    return res.status(500).json({ ok: false, error: 'Failed to load API keys' });
  }
});

app.post('/api-keys', authenticateUser, async (req, res) => {
  try {
    const profile = await getUserProfile(req.user.uid);
    if ((profile.plan || 'free') !== 'pro' || profile.developerMode !== true) {
      return res.status(403).json({ ok: false, error: 'Developer mode required' });
    }

    const key = `icd_${crypto.randomBytes(24).toString('hex')}`;
    const keyHash = hashApiKey(key);
    const last4 = key.slice(-4);

    await admin.firestore().collection('apiKeys').doc(keyHash).set({
      uid: req.user.uid,
      last4,
      active: true,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    return res.json({ ok: true, key, keyId: keyHash, last4 });
  } catch (error) {
    return res.status(500).json({ ok: false, error: 'Failed to create API key' });
  }
});

app.delete('/api-keys/:keyId', authenticateUser, async (req, res) => {
  const keyId = req.params.keyId;
  try {
    const profile = await getUserProfile(req.user.uid);
    if ((profile.plan || 'free') !== 'pro' || profile.developerMode !== true) {
      return res.status(403).json({ ok: false, error: 'Developer mode required' });
    }

    const keyRef = admin.firestore().collection('apiKeys').doc(keyId);
    const keySnap = await keyRef.get();
    if (!keySnap.exists || keySnap.data().uid !== req.user.uid) {
      return res.status(404).json({ ok: false, error: 'API key not found' });
    }

    await keyRef.set({
      active: false,
      revokedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return res.json({ ok: true });
  } catch (error) {
    return res.status(500).json({ ok: false, error: 'Failed to revoke API key' });
  }
});

app.post('/upload', upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ ok: false, error: 'No file uploaded' });
  }
  const { originalname, mimetype, size } = req.file;
  fs.unlink(req.file.path, () => {});
  return res.json({
    ok: true,
    file: {
      originalName: originalname,
      mimeType: mimetype,
      size
    }
  });
});

app.post('/convert', authenticateUser, upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ ok: false, error: 'No file uploaded' });
  }

  try {
    const profile = await getUserProfile(req.user.uid);
    const result = await deductCredits(req.user.uid, 25, profile);
    if (!result.ok) {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json(result);
    }
  } catch (error) {
    fs.unlink(req.file.path, () => {});
    return res.status(500).json({ ok: false, error: 'Failed to deduct credits' });
  }

  try {
    await forwardToPython(req, res, req.file.path);
    res.on('close', () => {
      fs.unlink(req.file.path, () => {});
    });
  } catch (error) {
    fs.unlink(req.file.path, () => {});
    return res.status(500).json({ ok: false, error: 'Failed to reach Python service' });
  }
});

app.post('/api/convert', authenticateApiKey, upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ ok: false, error: 'No file uploaded' });
  }

  try {
    await forwardToPython(req, res, req.file.path);
    res.on('close', () => {
      fs.unlink(req.file.path, () => {});
    });
  } catch (error) {
    fs.unlink(req.file.path, () => {});
    return res.status(500).json({ ok: false, error: 'Failed to reach Python service' });
  }
});

app.post('/credits/deduct', authenticateUser, async (req, res) => {
  const amount = Number(req.body?.amount ?? 1);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ ok: false, error: 'Invalid amount' });
  }

  try {
    const profile = await getUserProfile(req.user.uid);
    const result = await deductCredits(req.user.uid, amount, profile);
    if (!result.ok) {
      return res.status(400).json(result);
    }
    return res.json(result);
  } catch (error) {
    return res.status(500).json({ ok: false, error: 'Failed to deduct credits' });
  }
});

const port = process.env.PORT || 3001;
app.listen(port, () => {
  console.log(`Node API listening on ${port}`);
});

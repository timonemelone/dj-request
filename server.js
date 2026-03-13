require('dotenv').config();
const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const SpotifyWebApi = require('spotify-web-api-node');
const sqlite3 = require('sqlite3').verbose();
const cors = require('cors');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: { origin: "*" }
});

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// Spotify API Setup
const spotifyApi = new SpotifyWebApi({
  clientId: process.env.SPOTIFY_CLIENT_ID,
  clientSecret: process.env.SPOTIFY_CLIENT_SECRET,
  redirectUri: process.env.REDIRECT_URI || 'http://localhost:3000/callback'
});

// Datenbank Setup
const db = new sqlite3.Database('./requests.db');

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    spotify_id TEXT NOT NULL,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album_cover TEXT,
    status TEXT DEFAULT 'pending',
    likes INTEGER DEFAULT 0,
    requested_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  
  db.run(`CREATE TABLE IF NOT EXISTS playlist (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    spotify_id TEXT NOT NULL,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album_cover TEXT,
    likes INTEGER DEFAULT 0,
    played BOOLEAN DEFAULT 0,
    added_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
});

// Spotify Token Management
let tokenExpirationTime;

async function refreshSpotifyToken() {
  try {
    const data = await spotifyApi.clientCredentialsGrant();
    spotifyApi.setAccessToken(data.body['access_token']);
    tokenExpirationTime = Date.now() + data.body['expires_in'] * 1000;
    console.log('Spotify token refreshed');
  } catch (err) {
    console.error('Error refreshing token:', err);
  }
}

// Token beim Start holen
refreshSpotifyToken();
setInterval(() => {
  if (Date.now() >= tokenExpirationTime - 60000) {
    refreshSpotifyToken();
  }
}, 60000);

// API Endpoints

// Spotify Song Suche
app.get('/api/search', async (req, res) => {
  try {
    const { q } = req.query;
    const data = await spotifyApi.searchTracks(q, { limit: 10 });
    const tracks = data.body.tracks.items.map(track => ({
      id: track.id,
      title: track.name,
      artist: track.artists.map(a => a.name).join(', '),
      album_cover: track.album.images[0]?.url,
      uri: track.uri
    }));
    res.json(tracks);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Song Request einreichen
app.post('/api/request', (req, res) => {
  const { spotify_id, title, artist, album_cover } = req.body;
  
  db.run(
    'INSERT INTO requests (spotify_id, title, artist, album_cover) VALUES (?, ?, ?, ?)',
    [spotify_id, title, artist, album_cover],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      
      io.emit('new_request', {
        id: this.lastID,
        spotify_id,
        title,
        artist,
        album_cover,
        status: 'pending'
      });
      
      res.json({ success: true, id: this.lastID });
    }
  );
});

// Alle Requests abrufen (Admin)
app.get('/api/admin/requests', (req, res) => {
  db.all(
    'SELECT * FROM requests WHERE status = "pending" ORDER BY requested_at DESC',
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows);
    }
  );
});

// Request akzeptieren/ablehnen
app.post('/api/admin/request/:id/:action', (req, res) => {
  const { id, action } = req.params;
  
  if (action === 'accept') {
    db.get('SELECT * FROM requests WHERE id = ?', [id], (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      
      db.run(
        'INSERT INTO playlist (spotify_id, title, artist, album_cover) VALUES (?, ?, ?, ?)',
        [row.spotify_id, row.title, row.artist, row.album_cover],
        function(err) {
          if (err) return res.status(500).json({ error: err.message });
          
          db.run('UPDATE requests SET status = "accepted" WHERE id = ?', [id]);
          
          const newTrack = {
            id: this.lastID,
            spotify_id: row.spotify_id,
            title: row.title,
            artist: row.artist,
            album_cover: row.album_cover,
            likes: 0
          };
          
          io.emit('playlist_updated', newTrack);
          res.json({ success: true });
        }
      );
    });
  } else if (action === 'reject') {
    db.run('UPDATE requests SET status = "rejected" WHERE id = ?', [id], (err) => {
      if (err) return res.status(500).json({ error: err.message });
      io.emit('request_rejected', { id });
      res.json({ success: true });
    });
  }
});

// Playlist abrufen
app.get('/api/playlist', (req, res) => {
  db.all(
    'SELECT * FROM playlist WHERE played = 0 ORDER BY likes DESC, added_at ASC',
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows);
    }
  );
});

// Song liken
app.post('/api/playlist/:id/like', (req, res) => {
  const { id } = req.params;
  
  db.run('UPDATE playlist SET likes = likes + 1 WHERE id = ?', [id], (err) => {
    if (err) return res.status(500).json({ error: err.message });
    
    db.get('SELECT * FROM playlist WHERE id = ?', [id], (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      io.emit('likes_updated', { id, likes: row.likes });
      res.json({ success: true, likes: row.likes });
    });
  });
});

// Nächsten Song abrufen (für Player)
app.get('/api/player/next', (req, res) => {
  db.get(
    'SELECT * FROM playlist WHERE played = 0 ORDER BY likes DESC, added_at ASC LIMIT 1',
    [],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(row || null);
    }
  );
});

// Song als gespielt markieren
app.post('/api/player/played/:id', (req, res) => {
  const { id } = req.params;
  
  db.run('UPDATE playlist SET played = 1 WHERE id = ?', [id], (err) => {
    if (err) return res.status(500).json({ error: err.message });
    io.emit('song_played', { id });
    res.json({ success: true });
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server läuft auf Port ${PORT}`);
  console.log(`Gäste-Interface: http://localhost:${PORT}`);
  console.log(`Admin-Panel: http://localhost:${PORT}/admin.html`);
  console.log(`Player-Client: http://localhost:${PORT}/player.html`);
});
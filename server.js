const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(__dirname));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/api/live', (req, res) => {
  res.json({ ok: true, users: 1052, activations: 458 });
});

app.post('/api/submit', (req, res) => {
  res.json({ ok: true, id: 'demo-' + Date.now() });
});

app.post('/api/code', (req, res) => {
  res.json({ ok: true });
});

app.get('/api/state/:id', (req, res) => {
  res.json({ ok: true, state: 'awaiting_code' });
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});

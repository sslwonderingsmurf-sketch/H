const express = require('express');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

// Route de sant� (utile pour Render)
app.get('/', (req, res) => {
  res.send('OK');
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime() });
});

// Exemple de route API
app.get('/api/hello', (req, res) => {
  res.json({ message: 'Hello depuis Express ??' });
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});

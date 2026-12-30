// Websites allowed to call this API from a browser. Our own domains are always allowed;
// ALLOWED_ORIGINS can add more (comma-separated).
const OWN = [
  'https://nexgenailife.com',
  'https://www.nexgenailife.com',
  'https://nexgenlife.onrender.com',
  'https://nesgenlife.studio',
];
const clean = o => o.trim().replace(/\/+$/, '').toLowerCase();

module.exports = [...new Set([...OWN, ...(process.env.ALLOWED_ORIGINS || '').split(',')].map(clean).filter(Boolean))];

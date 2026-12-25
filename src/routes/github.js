// src/routes/github.js — connect a product repository (read-only)
const router = require('express').Router();
const { body } = require('express-validator');
const { authenticate } = require('../middleware/authenticate');
const { requireSubscription } = require('../middleware/requireSubscription');
const { validate } = require('../middleware/validate');
const github = require('../services/githubService');
const { auditLog } = require('../services/auditService');

router.use(authenticate);
const run = fn => async (req, res, next) => { try { res.json({ success: true, ...await fn(req) }); } catch (err) { next(err); } };

router.get('/status', run(req => github.status(req.user.id)));

router.post('/connect', requireSubscription,
  [body('token').isString().trim().matches(/^github_pat_[A-Za-z0-9_]{20,250}$/).withMessage('Paste a fine-grained GitHub token (it starts with github_pat_)')],
  validate,
  run(async req => {
    const result = await github.connect(req.user.id, req.body.token);
    await auditLog({ action: 'OAUTH_LINKED', userId: req.user.id, req, metadata: { provider: 'github', purpose: 'repo-read' } });
    return result;
  }));

router.get('/repos', requireSubscription, run(async req => ({ repos: await github.listRepos(req.user.id) })));

// Disconnecting never requires a subscription.
router.delete('/connect', run(async req => { await github.disconnect(req.user.id); return { connected: false }; }));

module.exports = router;

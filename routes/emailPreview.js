const express = require('express');
const fs = require('fs');
const router = express.Router();
const tools = require("../app/tools");
const config = require('../config');
const { renderRawPreview } = require('../app/emailRawPreview');

router.get('/', async function(req, res) {
    try {
        const mailKey = req.query.mailKey;
        if (!mailKey || !/^[A-Fa-f0-9]+$/.test(mailKey)) {
            return res.status(400).send('Invalid mailKey');
        }
        const baseDir = req.query.isDeleted ? config.DELETED_DIR : config.QUARANTINE_DIR;
        const mailFile = tools.resolveWithinDir(baseDir, mailKey + '.MAI');
        const view = String(req.query.view || '').toUpperCase();
        const inHTML = view === 'HTML';
        const inRaw = view === 'RAW';
        const inHeaders = view === 'HEADERS';
        const showImages = inHTML && req.query.showImages === 'true';

        let mailMessage;
        if (inRaw || inHeaders) {
            mailMessage = renderRawPreview(fs.readFileSync(mailFile, 'utf8'), inHeaders);
        } else if (inHTML && showImages) {
            mailMessage = await tools.emailExtractWithImages(mailFile);
        } else {
            mailMessage = await tools.emailExtract(mailFile, inHTML);
        }

        const csp = inHTML && showImages
            ? "default-src 'none'; style-src 'unsafe-inline'; img-src data: https: http:; sandbox allow-same-origin"
            : "default-src 'none'; style-src 'unsafe-inline'; sandbox allow-same-origin";
        res.setHeader('Content-Security-Policy', csp);
        res.send(mailMessage);
    } catch {
        res.status(400).send('Invalid request');
    }
});

module.exports = router;
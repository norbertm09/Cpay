'use strict';
const winston = require('winston');
const { redact } = require('./redact');
// Audit 2026-12-03 (confidentialité, constat 5) : chaque entrée est masquée (clés sensibles, e-mails, téléphones,
// jetons, chaînes longues) avant tout transport — le message comme les métadonnées.
const redactFormat = winston.format((info) => {
  const { level, message, timestamp, stack, ...meta } = info;
  const cleaned = redact({ message, stack, ...meta });
  return Object.assign(info, cleaned, { level, timestamp });
});
const logger  = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    redactFormat(),
    winston.format.errors({ stack: true }),
    process.env.NODE_ENV === 'production'
      ? winston.format.json()
      : winston.format.combine(winston.format.colorize(), winston.format.simple())
  ),
  transports: [new winston.transports.Console()],
});
module.exports = logger;

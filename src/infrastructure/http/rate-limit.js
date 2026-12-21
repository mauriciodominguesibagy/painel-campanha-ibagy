/** Aplica rate limit por IP com contador atômico e persistente no PostgreSQL. */
import { createHash } from 'node:crypto';

const incrementRateLimitSql = `
  INSERT INTO api_rate_limits (client_key, window_started_at, request_count)
  VALUES ($1, NOW(), 1)
  ON CONFLICT (client_key) DO UPDATE
  SET request_count = CASE
        WHEN api_rate_limits.window_started_at <=
          NOW() - ($2::INTEGER * INTERVAL '1 second')
          THEN 1
        ELSE api_rate_limits.request_count + 1
      END,
      window_started_at = CASE
        WHEN api_rate_limits.window_started_at <=
          NOW() - ($2::INTEGER * INTERVAL '1 second')
          THEN NOW()
        ELSE api_rate_limits.window_started_at
      END,
      updated_at = NOW()
  RETURNING request_count,
            GREATEST(
              1,
              CEIL(EXTRACT(EPOCH FROM (
                window_started_at
                + ($2::INTEGER * INTERVAL '1 second')
                - NOW()
              )))
            )::INTEGER AS retry_after_seconds
`;

/** Cria middleware que responde 429 ao exceder a janela e 503 se o banco falhar. */
export function createRateLimitMiddleware(database, config) {
  return async function rateLimit(req, res, next) {
    const clientKey = createHash('sha256')
      .update(req.ip || 'unknown')
      .digest('hex');
    try {
      const result = await database.query(incrementRateLimitSql, [
        clientKey,
        config.rateLimitWindowSeconds
      ]);
      const state = result.rows[0];
      if (!state) {
        throw new Error('A atualização do limite de chamadas não retornou um estado.');
      }
      if (state.request_count > config.rateLimitMax) {
        res.set('Retry-After', String(Math.max(state.retry_after_seconds, 1)));
        return res.status(429).json({ error: 'rate_limit_exceeded' });
      }
      return next();
    } catch (error) {
      console.error(JSON.stringify({
        level: 'error',
        event: 'rate_limit_store_unavailable',
        code: error.code || 'DATABASE_ERROR'
      }));
      return res.status(503).json({ error: 'temporarily_unavailable' });
    }
  };
}

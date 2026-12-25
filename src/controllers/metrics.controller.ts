import { Request, Response } from 'express';
import client from 'prom-client';

const register = new client.Registry();
client.collectDefaultMetrics({ register });

export const getPrometheusMetrics = async (req: Request, res: Response) => {
  try {
    res.set('Content-Type', register.contentType);
    res.end(await register.metrics());
  } catch (err: any) {
    console.error('[Metrics] Failed to collect metrics:', err?.message || err);
    res.status(500).end(process.env.NODE_ENV === 'production' ? 'Internal Server Error' : (err?.message || 'Error'));
  }
};

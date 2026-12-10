import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import { modelPath, smartTurn, smartTurnAvailable, smartTurnRuntimeAvailable } from '#services/smart_turn'

/**
 * Smart Turn v3 (Fake real-time's end of turn, services/turn_segments.ts): say whether it can run
 * on this computer, and load it once so his first check isn't the slow cold one (1.8 s on the
 * first load here). Called a few seconds after startup from start/coordinator.ts, never as a
 * preload: a preload of its own (2026-11-23) changed the order AdonisJS's parallel preload imports
 * evaluate in, and the routes file then read `middleware` before start/kernel had finished
 * (ReferenceError at boot; the bridge was down 3 minutes).
 */
export async function announceSmartTurn() {
  const info = { runtime: smartTurnRuntimeAvailable(), model: path.basename(modelPath()), node: `${process.version} ${process.arch}` }
  if (!smartTurnAvailable()) return logger.info(info, 'smart turn: not available here (Fake real-time uses its pause rule)')
  try {
    const r = await smartTurn(new Float32Array(16000))
    logger.info({ ...info, warmMs: Math.round(r.ms) }, 'smart turn: ready')
  } catch (error) {
    logger.warn({ ...info, err: (error as Error).message }, 'smart turn: failed to load')
  }
}

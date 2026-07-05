import { describe, it, expect } from 'vitest';
import { solvePowNode } from '../src/services/powSolver';

// DeepSeek'ten yakalanan GERÇEK bir PoW örneği (discovery-output.json).
// Bu, indirilen wasm'ın doğru "answer"ı üretip üretmediğini doğrular.
// Eğer DeepSeek wasm'ı güncellerse bu test kırılır → algoritma değişti sinyali.
const KNOWN = {
  challenge: 'd4277eaf11ab98f2b3d7fcf207d7030983e2fde62517aad791a291a735c42743',
  salt: 'd5d0c0e6a1ebc4636769',
  expire_at: 1782343123553,
  difficulty: 144000,
  expectedAnswer: 97140,
};

describe('PoW Solver (DeepSeekHashV1 wasm)', () => {
  it('bilinen challenge için doğru answer üretir', () => {
    const answer = solvePowNode(KNOWN.challenge, KNOWN.salt, KNOWN.expire_at, KNOWN.difficulty);
    expect(answer).toBe(KNOWN.expectedAnswer);
  });
});

import { removeE2eSilos } from './silos.ts';

/** Remove o silo criado no teste; com E2E_KEEP_SILO=1 ele fica de pé para inspeção manual. */
export default function teardown(): void {
  if (process.env['E2E_KEEP_SILO'] === '1') return;
  removeE2eSilos();
}

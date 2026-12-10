import { NextResponse } from 'next/server';

// Unauthenticated liveness probe for the ALB / container healthcheck.
// Listed in PUBLIC_PATHS in src/proxy.ts. Returns no data.
export function GET(): NextResponse {
  return NextResponse.json({ ok: true });
}

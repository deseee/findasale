# Throwaway values for the test copy. Nothing here exists anywhere else.
export DATABASE_URL=postgresql://findasale:findasale@localhost:5432/findasale_test
export JWT_SECRET=qa-throwaway-jwt-secret-000000000000000000
export JWT_REFRESH_SECRET=qa-throwaway-refresh-secret-0000000000000
export OAUTH_BRIDGE_SECRET=qa-throwaway-bridge-secret-00000000000000
export SOCIAL_TOKEN_ENC_KEY=0000000000000000000000000000000000000000000000000000000000000000
export REVALIDATE_SECRET=qa-throwaway-revalidate
export NEXTAUTH_SECRET=qa-throwaway-nextauth-secret NEXTAUTH_URL=http://localhost:3000
export FRONTEND_URL=http://localhost:3000 ALLOWED_ORIGINS=http://localhost:3000 BACKEND_URL=http://localhost:3001
export NEXT_PUBLIC_API_URL=http://localhost:3001/api NEXT_PUBLIC_SITE_URL=http://localhost:3000 NEXT_PUBLIC_FRONTEND_URL=http://localhost:3000
export RATE_LIMIT_WHITELIST_IPS=127.0.0.1,::1,::ffff:127.0.0.1
export WEBAUTHN_RP_ID=localhost WEBAUTHN_ORIGIN=http://localhost:3000
export RESEND_FROM_EMAIL=qa@example.com SUPPORT_EMAIL=qa@example.com
export SQUARE_ENVIRONMENT=sandbox OUTREACH_ENABLED=false SCRAPER_ENABLED=false
export NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=4096

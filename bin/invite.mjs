#!/usr/bin/env node
// Give a friend their own address for their Voice bridge, under your domain, with no account
// or domain on their side:
//
//   node bin/invite.mjs ali              creates https://ali-voice.<zone> and copies an invite
//                                        code to the clipboard (send it to Ali privately)
//   node bin/invite.mjs ali --remove     switches Ali off: deletes his tunnel and address
//   node bin/invite.mjs --list           lists invited friends
//
// It makes a Cloudflare Tunnel (free) whose traffic goes to port 3333 on the friend's Mac,
// and a DNS record for it. The invite code holds the address and the tunnel's token; Ali
// pastes it into `node bin/join.mjs` (the voice-setup skill runs that). The token only lets
// someone run that one tunnel, but treat it as a secret: it's never printed, only copied.
//
// Needs a Cloudflare API token with "Cloudflare Tunnel: Edit" (account) and "DNS: Edit"
// (zone) in CLOUDFLARE_API_TOKEN. Menawer's lives in 1Password; run it as:
//   CLOUDFLARE_API_TOKEN="op://AI-Agents/Cloudflare Tunnels/credential" ~/.claude/bin/op-mcp node bin/invite.mjs ali
import { execFileSync } from 'node:child_process'

const ZONE = process.env.VOICE_INVITE_ZONE ?? 'menawer.com'
// Accepts the bare token, or Cloudflare's "test this token" curl line it was copied with.
const RAW = process.env.CLOUDFLARE_API_TOKEN ?? ''
const TOKEN = RAW.match(/Bearer\s+([A-Za-z0-9_-]{30,})/)?.[1] ?? RAW.trim()
const PREFIX = 'voice-friend-' // tunnel names, so --list and --remove only touch these

if (!TOKEN) {
  console.error('CLOUDFLARE_API_TOKEN is not set (see the top of this file).')
  process.exit(1)
}

async function cf(method, path, body) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: { 'Authorization': `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => ({}))
  if (!json.success) {
    const why = (json.errors ?? []).map((e) => `${e.code}: ${e.message}`).join('; ') || `HTTP ${res.status}`
    throw new Error(`${method} ${path.split('?')[0]} failed (${why})`)
  }
  return json.result
}

const args = process.argv.slice(2)
const name = args.find((a) => !a.startsWith('--'))?.toLowerCase()

const [zone] = await cf('GET', `/zones?name=${ZONE}`)
if (!zone) throw new Error(`The token can't see the zone ${ZONE}.`)
const account = zone.account.id
const tunnels = (await cf('GET', `/accounts/${account}/cfd_tunnel?is_deleted=false&per_page=100`)).filter((t) => t.name.startsWith(PREFIX))

if (args.includes('--list')) {
  if (!tunnels.length) console.log('No friends invited yet.')
  for (const t of tunnels) console.log(`${t.name.slice(PREFIX.length).padEnd(16)} https://${t.name.slice(PREFIX.length)}-voice.${ZONE}  ${t.status}`)
  process.exit(0)
}

if (!name || !/^[a-z0-9]([a-z0-9-]{0,20}[a-z0-9])?$/.test(name)) {
  console.error('Usage: node bin/invite.mjs <name> [--remove]   (name: letters, numbers, dashes)')
  process.exit(1)
}
const host = `${name}-voice.${ZONE}`
const tunnelName = `${PREFIX}${name}`
const existing = tunnels.find((t) => t.name === tunnelName)
const [record] = await cf('GET', `/zones/${zone.id}/dns_records?type=CNAME&name=${host}`)

if (args.includes('--remove')) {
  if (record) await cf('DELETE', `/zones/${zone.id}/dns_records/${record.id}`)
  if (existing) {
    await cf('DELETE', `/accounts/${account}/cfd_tunnel/${existing.id}/connections`).catch(() => {})
    await cf('DELETE', `/accounts/${account}/cfd_tunnel/${existing.id}`)
  }
  console.log(record || existing ? `✓ ${name} is switched off (${host} no longer works).` : `${name} wasn't invited.`)
  process.exit(0)
}

// Create (or reuse) the tunnel, point it at the friend's bridge, and give it the address.
const tunnel = existing ?? (await cf('POST', `/accounts/${account}/cfd_tunnel`, { name: tunnelName, config_src: 'cloudflare' }))
await cf('PUT', `/accounts/${account}/cfd_tunnel/${tunnel.id}/configurations`, {
  config: { ingress: [{ hostname: host, service: 'http://127.0.0.1:3333' }, { service: 'http_status:404' }] },
})
const dns = { type: 'CNAME', name: host, content: `${tunnel.id}.cfargotunnel.com`, proxied: true, comment: 'Voice bridge for a friend (bin/invite.mjs)' }
if (record) await cf('PUT', `/zones/${zone.id}/dns_records/${record.id}`, dns)
else await cf('POST', `/zones/${zone.id}/dns_records`, dns)
const token = await cf('GET', `/accounts/${account}/cfd_tunnel/${tunnel.id}/token`)

const invite = 'vbinv1.' + Buffer.from(JSON.stringify({ o: `https://${host}`, t: token })).toString('base64url')
execFileSync('pbcopy', { input: invite })
console.log(`✓ ${existing ? 'Refreshed' : 'Invited'} ${name}: https://${host}`)
console.log("The invite code is on your clipboard. Send it to them privately; they paste it when the setup asks.")
console.log(`Switch them off any time: node bin/invite.mjs ${name} --remove`)

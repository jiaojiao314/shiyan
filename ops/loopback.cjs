// Process-level guard for audited reader code. Decoders use their own macOS sandbox.
'use strict'
const net = require('node:net')
const tls = require('node:tls')
const dns = require('node:dns')
const lookup = dns.lookup
const allowLan = process.env.SHIYAN_ALLOW_LAN_LISTEN === '1'
const expectedPort = typeof process.env.PORT === 'string' && /^\d+$/.test(process.env.PORT) ? Number(process.env.PORT) : null
const deny = () => { throw Error('仅限本机离线阅读') }
for (const target of [dns, dns.promises]) {
  for (const k of Object.keys(target)) {
    if (/^(lookup|resolve|reverse)/.test(k)) target[k] = deny
  }
}
dns.lookup = (host,...args) => (host === '127.0.0.1' || host === '::1' || (allowLan && host === '0.0.0.0')) ? lookup(host,...args) : deny()
net.Socket.prototype.connect = deny
net.connect = deny
net.createConnection = deny
tls.connect = deny
require('node:dgram').createSocket = deny
globalThis.fetch = deny
const listen = net.Server.prototype.listen
net.Server.prototype.listen = function (...args) {
  const first = args[0]
  const isObj = typeof first === 'object' && first !== null
  const host = isObj ? first.host : args[1]
  const rawPort = isObj ? first.port : first
  const port = typeof rawPort === 'number' ? rawPort : (typeof rawPort === 'string' && /^\d+$/.test(rawPort) ? Number(rawPort) : NaN)
  const isLoopback = host === '127.0.0.1' || host === '::1'
  const isAllowedLan = allowLan && host === '0.0.0.0' && Number.isInteger(port) && (port === 0 || (expectedPort !== null && port === expectedPort))
  if (!isLoopback && !isAllowedLan) deny()
  return listen.apply(this,args)
}
require('node:module').syncBuiltinESMExports()

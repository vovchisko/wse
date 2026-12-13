/**
 * @import { WseError, WSE_REASON, WSE_ERROR } from './common.js'
 * @import { WebSocket } from 'ws'
 *
 * WSE Server Architecture:
 *
 * - client = WseIdentity (authenticated user)
 * - conn = WseConnection (single connection/device)
 * - client.conns = Map of WseConnection (user's devices)
 * - conn.client = WseIdentity (which user this connection belongs to)
 *
 * Authentication Flow:
 * 1. Client sends authentication data via client.connect(identity, meta)
 * 2. Server receives this as conn.identity (original auth data like tokens, tickets)
 * 3. Server validates conn.identity in the identify() callback
 * 4. Server calls accept(cid) with resolved user identifier (user ID, account ID)
 * 5. WseIdentity is created with the resolved cid, not the original identity
 *
 * Data Locations:
 * - conn.identity: Original authentication data (tokens, credentials, etc.)
 * - conn.cid / client.cid: Resolved user identifier after successful authentication
 * - client.identity: Does not exist - use conn.identity for original auth data
 */

import { WebSocket, WebSocketServer } from 'ws'
import Signal                         from 'a-signal'

import { EventEmitter } from './emitter.js'

import { WseJSON }                                     from './protocol.js'
import { check_tO, make_stamp, tO_armed, WSE_ERROR, WSE_REASON, WseError } from './common.js'
import { RpcManager }                                  from './rpc-man.js'
import { WseLink }                                     from './link.js'
import { frames_of, write_frames }                     from './frames.js'

const CLIENT_STRANGER = 'CLIENT_STRANGER'
const CLIENT_VALIDATING = 'CLIENT_VALIDATING'
const CLIENT_CHALLENGED = 'CLIENT_CHALLENGED'
const CLIENT_VALID = 'CLIENT_VALID'

export class WseConnection {
  /**
   * WSE Connection instance representing a single WebSocket connection.
   * One user (WseIdentity/client) can have multiple connections (devices).
   *
   * @param {WebSocket} ws_conn - The underlying WebSocket connection
   * @param {WseServer} server - The WSE server instance
   */
  constructor (ws_conn, server) {
    /** @type {*|null} Original authentication data sent by client (tokens, credentials, etc.) */
    this.identity = null

    /** @type {object} Additional metadata provided during connection */
    this.meta = {}

    /** @type {*} Challenge quest data for CRA authentication */
    this.challenge_quest = null

    /** @type {*} Challenge response from client */
    this.challenge_response = null

    /** @type {string} Internal validation status */
    this.valid_stat = CLIENT_STRANGER

    /** @type {string} Unique connection identifier */
    this.conn_id = make_stamp(15)

    /** @type {string} Remote client address */
    this.remote_addr = ''

    /** @type {WseIdentity|null} Associated client identity - which user this connection belongs to (null until authenticated) */
    Object.defineProperty(this, 'client', { enumerable: false, value: null, writable: true })

    /** @type {import('ws').WebSocket} Underlying WebSocket connection */
    Object.defineProperty(this, 'ws_conn', { enumerable: false, value: ws_conn })

    /** @type {WseServer} Parent WSE server instance */
    Object.defineProperty(this, 'server', { enumerable: false, value: server })

    // Per-connection callback map for server->client calls. Correlating responses
    // globally by stamp lets any connection settle a call issued on another one;
    // scoping the map to the connection binds a response to its own outgoing calls.
    Object.defineProperty(this, '_rpcManager', { enumerable: false, value: new RpcManager() })

    Object.defineProperty(this, '_unlisten', { enumerable: false, value: () => {}, writable: true })

    /** @type {Array<[*, boolean]>|null} Frames queued while the server is corked */
    Object.defineProperty(this, '_queue', { enumerable: false, value: null, writable: true })

    /** @type {*} Authentication-deadline timer handle, cleared once valid or closed */
    Object.defineProperty(this, '_auth_timer', { enumerable: false, value: null, writable: true })
  }

  /**
   * Release the authentication deadline.
   * Every path that stops caring about this connection has to call it: the drop paths
   * wipe the socket's listeners before closing, so the `close` handler that would
   * otherwise clear the timer is already gone and it stays pending for the whole tO.
   * @private
   */
  _clear_auth_timer () {
    if (this._auth_timer) {
      clearTimeout(this._auth_timer)
      this._auth_timer = null
    }
  }

  /**
   * WebSocket ready state.
   * @returns {number} WebSocket ready state (0=CONNECTING, 1=OPEN, 2=CLOSING, 3=CLOSED)
   */
  get readyState () {
    return this.ws_conn.readyState
  }

  /**
   * Resolved client ID after successful authentication.
   * This is the validated user identifier (e.g., user ID, account ID) assigned during authentication.
   * @returns {string|null} Client ID or null if not authenticated
   */
  get cid () {
    return this.client ? this.client.cid || null : null
  }

  /**
   * Associate this connection with a client identity.
   * @param {WseIdentity} client - The client identity to associate with
   * @private
   */
  _identify_as (client) {
    this.client = client
    this.valid_stat = CLIENT_VALID
  }

  /**
   * Send message to this specific connection.
   * @param {string} type - Message type identifier
   * @param {*} [payload] - Message payload data
   * @example
   * // In RPC handler
   * server.register('getUserData', (conn, payload) => {
   *   conn.send('userData', { name: 'John', id: conn.cid })
   *   return { success: true }
   * })
   */
  send (type, payload) {
    this._send_packed(this.server.protocol.pack({ type, payload }))
  }

  /**
   * Send an already-serialized frame to this connection, or queue it while the server is corked.
   * Lets broadcast/multi-device sends serialize once and reuse the result.
   * @param {string|Buffer|ArrayBuffer} packed - Pre-packed message produced by protocol.pack()
   * @private
   */
  _send_packed (packed) {
    if (!this.server._corks) return this.ws_conn.send(packed)
    if (!this._queue) {
      this._queue = []
      this.server._corked.add(this)
    }
    this._queue.push([ packed, typeof packed === 'string' ])
  }

  /**
   * Write what was queued while the server was corked, joined where the protocol can.
   * @private
   */
  _flush () {
    const queue = this._queue
    if (!queue) return
    this._queue = null
    this.server._corked.delete(this)
    if (this.ws_conn.readyState !== WebSocket.OPEN) return
    write_frames(queue, this.server.protocol, (frame, text) => this.ws_conn.send(frame, { binary: !text }))
  }

  /**
   * Close this specific connection. Anything queued by server.cork() goes out first.
   * @param {string|WSE_REASON} [reason] - Reason for closing connection
   */
  drop (reason = WSE_REASON.BY_SERVER) {
    this._flush()
    this.ws_conn.close(1000, String(reason))
  }

  /**
   * Send Remote Procedure Call request to the client.
   * @param {string} rp - Name of the remote procedure to call
   * @param {*} [payload] - Data to send with the RPC call
   * @returns {Promise<*>} Promise that resolves with the RPC result
   * @throws {WseError} Throws WseError with specific error codes:
   *   - WSE_ERROR.RP_TIMEOUT: Call timed out
   *   - WSE_ERROR.RP_NOT_REGISTERED: RPC not found on client
   *   - WSE_ERROR.RP_EXECUTION_FAILED: Client-side error
   *   - WSE_ERROR.RP_DISCONNECT: Connection lost during call
   * @example
   * // Basic RPC call to client
   * const result = await conn.call('ping')
   * console.log(result) // 'pong'
   *
   * // Handle RPC errors
   * try {
   *   const data = await conn.call('processData', { items: [1, 2, 3] })
   * } catch (error) {
   *   if (error.code === WSE_ERROR.RP_TIMEOUT) {
   *     console.log('Client request timed out')
   *   }
   * }
   */
  async call (rp, payload) {
    if (this.valid_stat === CLIENT_VALID && this.ws_conn.readyState === WebSocket.OPEN) {
      const connectionDisconnectSignal = {
        on: callback => this.server.disconnected.on((conn, code, reason) => {
          if (conn === this) callback(code, reason)
        }),
      }

      return this._rpcManager.call(
          this.server.protocol,
          rp,
          payload,
          this.server.tO || 0,
          data => this._send_packed(data),
          connectionDisconnectSignal,
      )
    } else {
      const err = new WseError(WSE_ERROR.CONNECTION_NOT_READY, { rp })
      this.server.error.emit(err, this)
      throw err
    }
  }
}

/**
 * Remote Procedure Call handler function.
 * @callback RPCHandler
 * @param {WseConnection} conn - The connection that made the RPC call
 * @param {*} payload - The payload sent with the RPC call
 * @returns {Promise<*>|*} The result to send back to the client
 * @throws {WseError|Error} Errors are automatically caught and sent to client
 */

export class WseServer {
  /**
   * Authentication callback to validate client identity and assign user ID.
   *
   * @callback WseServer.identifyCallback
   * @param {*} params.identity - Original authentication data from client (JWT, ticket, credentials, etc.)
   * @param {object} params.meta - Optional metadata from client (not used for auth validation)
   * @param {Function} params.accept - Call with resolved user ID to accept connection: accept(userId, welcomePayload)
   * @param {Function} params.refuse - Call to reject the connection
   * @param {object} [params.challenge] - Challenge-response data (if CRA is enabled)
   * @param {*} params.challenge.quest - Challenge sent to client
   * @param {*} params.challenge.response - Client's response to challenge
   * @param {string} params.id - Unique connection ID
   *
   * @example
   * // Basic token authentication
   * function identify({ identity, accept, refuse, meta }) {
   *   if (identity === 'valid-token') {
   *     accept('user-123', { message: 'Welcome!' })  // user-123 becomes the cid
   *   } else {
   *     refuse()
   *   }
   * }
   *
   * // Database ticket authentication (like network.js example)
   * async function identify({ identity, accept, refuse }) {
   *   const ticket = await Ticket.find({ value: identity.ticket })
   *   if (ticket) {
   *     accept(ticket.account_id.toString())  // account_id becomes the cid
   *   } else {
   *     refuse()
   *   }
   * }
   */

  /**
   * Generate CRA-auth challenge.
   *
   * @callback WseServer.CraGenerator
   * @param {*} identity identity, presented by user
   * @param {object} params.meta optional data from the client
   * @param {Function} params.quest function that accepts quest payload for user.
   */

  /**
   * handler for client connection
   *
   * @callback WseServer.handleConnected
   * @param {WseConnection} conn presented by user
   */

  /**
   * handle for client join (first connection)
   *
   * @callback WseServer.handleJoined
   * @param {WseIdentity} identity user identiry
   * @param {*} meta of user identiry - anything thta could be used as a token
   */

  /**
   * handle ignored message on the channel
   *
   * @callback WseServer.handleIgnored
   * @param {WseConnection} conn
   * @param {string} type
   * @param {*} payload
   */

  /**
   * handle identiry left
   *
   * @callback WseServer.handleLeft
   * @param {WseIdentity} identity
   * @param {number} code
   * @param {string|WSE_REASON} reason
   */

  /**
   * handle identiry disconnect
   *
   * @callback WseServer.handleDisconnected
   * @param {WseConnection} connection
   * @param {number} code
   * @param {string|WSE_REASON} reason
   */

  /**
   * handle error
   *
   * @callback WseServer.handleError
   * @param {WseError} error
   * @param {WseConnection} connection
   */

  /**
   * WseServer class for managing authenticated WebSocket connections.
   *
   * @param {object}    options see https://github.com/websockets/ws/#readme.
   *
   * @param {Function|WseServer.identifyCallback} options.identify Will be called for each new connection.
   * @param {number}    [options.connPerUser=1] How many connections allowed per user
   * @param {number}    [options.tO=20000] RP call timeout in milliseconds, also the auth deadline for new connections. 0 disables both.
   * @param {object}    [options.protocol=WseJSON] Overrides `wse_protocol` implementation. Use with caution.
   *
   * @example
   * ```javascript
   * // Basic authentication example
   * const server = new WseServer({
   *   port: 4200,
   *   identify: ({ identity, accept, refuse, meta }) => {
   *     // identity = original auth data from client.connect(identity, meta)
   *     // accept(cid) = resolved user ID that becomes client.cid
   *     if (identity === 'valid-token') {
   *       accept('user-123', { message: 'Welcome!' })  // 'user-123' becomes cid
   *     } else {
   *       refuse()
   *     }
   *   }
   * })
   *
   * // Database ticket authentication (like network.js example)
   * const server = new WseServer({
   *   identify: async ({ identity, accept, refuse }) => {
   *     const ticket = await Ticket.find({ value: identity.ticket })
   *     if (ticket) {
   *       accept(ticket.account_id.toString())  // account_id becomes cid
   *     } else {
   *       refuse()
   *     }
   *   }
   * })
   *
   * // Event handlers and RPC:
   * server.when.joined((client, meta) => {
   *   // client = WseIdentity (authenticated user)
   *   console.log(`User ${client.cid} joined with ${client.conns.size} devices`)
   * })
   *
   * server.when.connected((conn) => {
   *   // conn = WseConnection (single device)
   *   console.log(`Device ${conn.conn_id} connected for user ${conn.cid}`)
   * })
   *
   * server.register('getData', (conn, payload) => {
   *   // conn = WseConnection, conn.client = WseIdentity
   *   // conn.identity = original auth data (e.g., { ticket: 'abc123' })
   *   // conn.cid = resolved user ID (e.g., '507f1f77bcf86cd799439011')
   *   return { userId: conn.cid, authData: conn.identity }
   * })
   * ```
   *
   * and classic ws params...
   * @param {number}    [options.backlog=511] The maximum length of the queue of pending connections
   * @param {Boolean}   [options.clientTracking=true] Specifies whether or not to track clients
   * @param {string}    [options.host] The hostname where to bind the server
   * @param {number}    [options.maxPayload=104857600] The maximum allowed message size
   * @param {Boolean}   [options.noServer=false] Enable no server mode
   * @param {string}    [options.path] Accept only connections matching this path
   * @param {(Boolean|Object)} [options.perMessageDeflate=false] Enable/disable permessage-deflate
   * @param {number}    [options.port] The port where to bind the server
   * @param {import('http').Server|import('https').Server|object} [options.server] A pre-created HTTP/S server to use
   * @param {Boolean}   [options.skipUTF8Validation=false] Specifies whether or not to skip UTF-8 validation for text and close messages
   * @param {Function}  [options.verifyClient] A hook to reject connections
   */
  constructor ({ protocol = undefined, identify, connPerUser = 1, tO = 20000, ...options }) {
    if (!identify) throw new WseError(WSE_ERROR.IDENTIFY_HANDLER_MISSING)

    /** @type {Map<string, WseIdentity>} Map of authenticated users (cid -> client) */
    this.clients = new Map()
    this.protocol = protocol || new WseJSON()
    this.identify = identify
    this.connPerUser = connPerUser
    this.tO = check_tO(tO)

    this.ws = null
    this.channel = new EventEmitter()

    this.joined = new Signal()
    this.left = new Signal()
    this.connected = new Signal()
    this.disconnected = new Signal()
    this.ignored = new Signal()
    this.error = new Signal()

    this._rpcManager = new RpcManager()

    /** @type {Map<string, { link: WseLink, meta: * }>} cid -> the gate its unhandled frames go to */
    this._routes = new Map()

    this._corks = 0

    /** @type {Set<WseConnection>} connections with frames queued while corked */
    this._corked = new Set()

    /**
     * Callback for handling when a new client (user) joins.
     * @callback JoinedCallback
     * @param {WseIdentity} client - The authenticated user identity
     * @param {object} meta - Additional metadata provided during connection
     */

    /**
     * Callback for handling when a connection (device) connects.
     * @callback ConnectedCallback
     * @param {WseConnection} conn - The established connection instance
     */

    /**
     * Callback for handling when a client (user) leaves.
     * @callback LeftCallback
     * @param {WseIdentity} client - The user identity that left
     * @param {number} code - WebSocket close code
     * @param {string} reason - Close reason description
     */

    /**
     * Callback for handling when a connection (device) closes.
     * @callback DisconnectedCallback
     * @param {WseConnection} conn - The connection that was closed
     * @param {number} code - WebSocket close code
     * @param {string} reason - Close reason description
     */

    /**
     * Callback for handling unhandled messages.
     * @callback IgnoredCallback
     * @param {WseConnection} conn - The connection that sent the message
     * @param {string} type - Message type identifier
     * @param {*} payload - Message payload data
     */

    /**
     * Callback for handling errors.
     * @callback ErrorCallback
     * @param {WseError} error - Error instance with details
     * @param {WseConnection} conn - Connection where error occurred
     */

    /**
     * Collection of signal binding functions extracted from their respective signals.
     * Each property is a function that binds handlers to specific events.
     *
     * Event Types:
     * - joined/left: User-level events (client = WseIdentity)
     * - connected/disconnected: Connection-level events (conn = WseConnection)
     *
     * @type {{
     *   joined: function(JoinedCallback): void,
     *   connected: function(ConnectedCallback): void,
     *   left: function(LeftCallback): void,
     *   disconnected: function(DisconnectedCallback): void,
     *   ignored: function(IgnoredCallback): void,
     *   error: function(ErrorCallback): void
     * }}
     */
    this.when = {
      joined: this.joined.extractOn(),
      connected: this.connected.extractOn(),
      left: this.left.extractOn(),
      disconnected: this.disconnected.extractOn(),
      ignored: this.ignored.extractOn(),
      error: this.error.extractOn(),
    }

    /**
     * @type {function}
     * @private
     */
    this._cra_generator = null

    this.ws = new WebSocketServer({ ...options, handleProtocols: _ => this.protocol.name })

    this._listen()
  }

  /**
   * Add listeners to the WS.
   * @private
   */
  _listen () {
    this.ws.on('connection', (ws_conn, req) => {
      const conn = new WseConnection(ws_conn, this)

      this._handle_connection(conn, req)

      // Reuse the RP timeout as an authentication deadline: a connection that never
      // reaches CLIENT_VALID (silent stranger, or a hung identify()) is dropped
      // instead of lingering half-open. tO of 0 disables it, matching RP semantics.
      if (tO_armed(this.tO)) {
        conn._auth_timer = setTimeout(() => {
          if (conn.valid_stat !== CLIENT_VALID) conn.ws_conn.close(1000, WSE_REASON.AUTH_TIMEOUT)
        }, this.tO)
      }

      conn.ws_conn.binaryType = 'arraybuffer'

      const onMessage = (message, isBinary) => {
        if (conn.valid_stat === CLIENT_VALIDATING) return

        try {
          const unpacked = this.protocol.unpack(isBinary ? message : message.toString())
          if (!Array.isArray(unpacked)) throw new WseError(WSE_ERROR.PROTOCOL_VIOLATION, { frame: unpacked })
          const frames = frames_of(unpacked)

          if (conn.valid_stat !== CLIENT_VALID) {
            if (frames === unpacked) throw new WseError(WSE_ERROR.PROTOCOL_VIOLATION, { frame: unpacked })
            return this._handle_stranger_message(conn, frames[0][0], frames[0][1])
          }

          for (const frame of frames) {
            if (conn.ws_conn.readyState !== WebSocket.OPEN) return
            if (!Array.isArray(frame)) throw new WseError(WSE_ERROR.PROTOCOL_VIOLATION, { frame })
            const [ type, payload, stamp ] = frame
            if (stamp) this._handle_valid_call(conn, type, payload, stamp)
            else if (type) this._handle_valid_message(conn, type, payload)
            else throw new WseError(WSE_ERROR.PROTOCOL_VIOLATION, { type, payload, stamp })
          }
        } catch (err) {
          const error = err?.type !== 'wse-error' ? new WseError(WSE_ERROR.MESSAGE_PROCESSING_ERROR, { raw: err }) : err
          error.message_from = conn.cid ? `${ conn.cid }#${ conn.conn_id }` : 'stranger'
          this.error.emit(error, conn)
          if (conn.cid && this.clients.has(conn.cid)) {
            this.clients.get(conn.cid)._conn_drop(conn.conn_id, 1000, WSE_REASON.PROTOCOL_ERR)
          } else {
            conn._clear_auth_timer()
            conn._unlisten()
            conn.ws_conn.close(1000, WSE_REASON.PROTOCOL_ERR)
          }
        }
      }

      const onClose = (code, reason) => {
        conn._clear_auth_timer()
        if (conn.cid && this.clients.has(conn.cid)) {
          const client = this.clients.get(conn.cid)
          client._conn_drop(conn.conn_id, code, reason)
        } else {
          this.disconnected.emit(conn, code, String(reason))
        }
      }

      const onError = e => this.error.emit(new WseError(WSE_ERROR.CONNECTION_ERROR, { raw: e }), conn)

      conn.ws_conn.on('message', onMessage)
      conn.ws_conn.on('close', onClose)
      conn.ws_conn.onerror = onError

      // Not removeAllListeners(): ws keeps a 'close' listener that takes the socket out of wss.clients.
      conn._unlisten = () => {
        conn.ws_conn.off('message', onMessage)
        conn.ws_conn.off('close', onClose)
      }
    })
  }

  /**
   * Generate challenge for connected user.
   * @param {WseServer.CraGenerator} cra_generator
   */
  useChallenge (cra_generator) {
    if (typeof cra_generator === 'function') {
      this._cra_generator = cra_generator
    } else {
      throw new WseError(WSE_ERROR.INVALID_CRA_GENERATOR)
    }
  }

  /**
   * Handle incoming connection.
   * @param {WseConnection} conn
   * @param {import('http').Request} req
   * @returns void
   * @private
   */
  _handle_connection (conn, req) {
    if (conn.ws_conn.protocol !== this.protocol.name) {
      conn.ws_conn.close(1000, WSE_REASON.PROTOCOL_ERR)
      return
    }

    // RESOLVING IPV4 REMOTE ADDR
    conn.remote_addr = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || ''
  }

  /**
   * Handle valid message from the client.
   * @param {WseConnection} conn
   * @param {string} type
   * @param {*} payload
   * @private
   */
  _handle_valid_message (conn, type, payload) {
    if (this.channel.emit(type, conn, payload)) return
    const route = this._routes.get(conn.cid)
    if (route) route.link._forward(conn, type, payload)
    else this.ignored.emit(conn, type, payload)
  }

  /**
   * Handle valid RP call from the client.
   * @param {WseConnection} conn
   * @param {string} type
   * @param {*} payload
   * @param {string} stamp
   * @private
   */
  _handle_valid_call (conn, type, payload, stamp) {
    // Responses never fall through — see the matching note in client._process_msg().
    if (type === this.protocol.internal_types.response || type === this.protocol.internal_types.response_error) {
      conn._rpcManager.handleResponse(stamp, payload, type === this.protocol.internal_types.response)
      return
    }

    if (!this._rpcManager.has(type)) {
      const route = this._routes.get(conn.cid)
      if (route) return route.link._forward(conn, type, payload, stamp)

      conn._send_packed(RpcManager.packError(this.protocol, new WseError(WSE_ERROR.RP_NOT_REGISTERED), stamp))
      return
    }

    const procedure = this._rpcManager.get(type)

    const rp_wrap = async () => {
      const result = await procedure(conn, payload)
      conn._send_packed(
          this.protocol.pack({
            type: this.protocol.internal_types.response,
            payload: result,
            stamp: stamp,
            rp: type,
          }),
      )
    }

    rp_wrap().catch(err => {
      conn._send_packed(RpcManager.packError(this.protocol, err, stamp))

      this.error.emit(
          new WseError(WSE_ERROR.RP_EXECUTION_FAILED, {
            rp: type,
            payload,
            stamp,
            cid: conn.cid,
            conn_id: conn.conn_id,
            err,
          }),
          conn,
      )
    })
  }

  /**
   * Register remote procedure. Value returned from the handler will be sent to requester.
   * @param {string} rp - Remote procedure name
   * @param {RPCHandler} handler - Function to handle RPC calls
   * @example
   * // Basic RPC
   * server.register('add', (conn, payload) => {
   *   return payload.a + payload.b
   * })
   *
   * // Async RPC with connection access
   * server.register('getUserData', async (conn, payload) => {
   *   const userData = await database.getUser(conn.cid)
   *   conn.send('notification', { message: 'Data retrieved' })
   *   return userData
   * })
   *
   * // RPC with error handling
   * server.register('deleteUser', (conn, payload) => {
   *   if (!payload.userId) {
   *     throw new WseError('INVALID_USER_ID', { provided: payload.userId })
   *   }
   *   return { deleted: true }
   * })
   */
  register (rp, handler) {
    this._rpcManager.register(rp, handler)
  }

  /**
   * Unregister existing RP.
   * @param {string} rp RP name
   */
  unregister (rp) {
    this._rpcManager.unregister(rp)
  }

  /**
   * Handle message from the client-stranger.
   * @param {WseConnection} conn
   * @param {string} type
   * @param {*} payload
   * @private
   */
  _handle_stranger_message (conn, type, payload) {
    if (conn.valid_stat === CLIENT_STRANGER) {
      if (type === this.protocol.internal_types.hi) {
        conn.valid_stat = CLIENT_VALIDATING
        conn.identity = payload.identity

        if (payload.meta && typeof payload.meta === 'object') conn.meta = { ...conn.meta, ...payload.meta }

        if (typeof this._cra_generator === 'function') {
          this._cra_generator(
              conn.identity,
              conn.meta,
              quest => {
                conn.challenge_quest = quest
                conn.send(this.protocol.internal_types.challenge, quest)
                conn.valid_stat = CLIENT_CHALLENGED
              },
              () => this._refuse_connection(conn),
          )
          return
        }
      } else {
        conn.ws_conn.close(1000, WSE_REASON.PROTOCOL_ERR)
        return
      }
    }

    if (conn.valid_stat === CLIENT_CHALLENGED) {
      // Bail out: without the return, a closing connection still reached identify()
      // with a null response, and a lax handler could accept() a ghost identity.
      if (type !== this.protocol.internal_types.challenge) {
        conn.ws_conn.close(1000, WSE_REASON.PROTOCOL_ERR)
        return
      }

      conn.challenge_response = payload
      conn.valid_stat = CLIENT_VALIDATING
    }

    const accept = (cid, welcome_payload) => {
      this._identify_connection(conn, cid, welcome_payload)
    }

    const refuse = () => {
      this._refuse_connection(conn)
    }

    const fail = err => {
      this.error.emit(err?.type === 'wse-error' ? err : new WseError(WSE_ERROR.MESSAGE_PROCESSING_ERROR, { raw: err }), conn)
      refuse()
    }

    try {
      const identified = this.identify({
        identity: conn.identity,
        meta: conn.meta,
        accept,
        refuse,
        challenge:
            typeof this._cra_generator === 'function'
                ? { quest: conn.challenge_quest, response: conn.challenge_response }
                : null,
        id: conn.conn_id,
      })
      if (typeof identified?.then === 'function') identified.then(null, fail)
    } catch (err) {
      fail(err)
    }
  }

  _refuse_connection (conn) {
    conn.ws_conn.close(1000, WSE_REASON.NOT_AUTHORIZED)
  }

  /**
   * Handle valid RP call from the client.
   * @param {WseConnection} conn
   * @param {string} cid Resolved user identifier.
   * @param {*} welcome_payload Payload from the server.
   * @private
   */
  _identify_connection (conn, cid, welcome_payload) {
    conn._clear_auth_timer()

    if (conn.valid_stat === CLIENT_VALID || conn.ws_conn.readyState !== WebSocket.OPEN) return

    if (!cid) return this._refuse_connection(conn)

    let wasNewIdentity = false

    let client = this.clients.get(cid)

    if (!client) {
      wasNewIdentity = true
      client = new WseIdentity(
          {
            meta: conn.meta,
            cid,
          },
          this,
      )
      this.clients.set(cid, client)
    }

    client._conn_add(conn)

    conn.send(this.protocol.internal_types.welcome, welcome_payload)

    // conn.meta, not the incoming frame: in the CRA flow the frame is the challenge
    // solution, so reading .meta off it lost the real meta — and threw outright
    // whenever the client solved with null.
    if (wasNewIdentity) this.joined.emit(client, conn.meta)
    else this._routes.get(cid)?.link._join(cid, this._routes.get(cid).meta)

    this.connected.emit(conn)
  }

  /**
   * Queue every frame sent to a socket until uncork(): then each socket gets its queue in order, frames of one
   * text (or binary) frames in a row joined into one frame where protocol.join() allows. Calls nest; the outermost
   * uncork() writes.
   */
  cork () {
    this._corks++
  }

  /**
   * Undo one cork(); the last one writes everything queued.
   */
  uncork () {
    if (!this._corks || --this._corks) return
    for (const conn of [ ...this._corked ]) conn._flush()
  }

  /**
   * Send message for everyone
   * @param type
   * @param payload
   */
  broadcast (type, payload) {
    const packed = this.protocol.pack({ type, payload })
    for (const client of this.clients.values()) {
      client._send_packed(packed)
    }
  }

  /**
   * Drop client with specific ID.
   * @param {string} id client ID
   * @param {WSE_REASON|string|Buffer} [reason] WSE_REASON
   * @param {number} [code] WebSocket close code that caused the leave
   */
  dropClient (id, reason = WSE_REASON.NO_REASON, code = 1000) {
    const client = this.clients.get(id)

    if (!client) return

    // Remove first: dropping the last connection re-enters dropClient() from
    // _conn_drop(), and the guard above has to stop that recursion before it
    // emits `left` a second time.
    this.clients.delete(id)
    this.unforward(id, reason)

    if (client.conns.size) client.drop(reason)

    this.left.emit(client, code, String(reason))
  }

  /**
   * Link a WseGate running on the other end of `port`, usually in a worker thread.
   * @param {import('node:worker_threads').MessagePort} port
   * @param {object} [options] - See WseLink.
   * @returns {WseLink}
   */
  link (port, options) {
    return new WseLink(this, port, options)
  }

  /**
   * Hand an authenticated client to a gate: every message and call the server itself does not handle goes
   * there, and the gate admits the client with `meta`. A client forwarded elsewhere leaves that gate first.
   * @param {string} cid
   * @param {WseLink} link
   * @param {*} [meta]
   */
  forward (cid, link, meta) {
    if (link.closed) throw new WseError(WSE_ERROR.LINK_CLOSED, { cid })
    if (!this.clients.has(cid)) throw new WseError(WSE_ERROR.NO_CLIENT_CONNECTION, { cid })
    const route = this._routes.get(cid)
    if (route?.link === link) return
    let copy
    try {
      copy = structuredClone(meta)
    } catch (raw) {
      throw new WseError(WSE_ERROR.MESSAGE_PROCESSING_ERROR, { cid, raw })
    }
    if (route) this.unforward(cid)
    this._routes.set(cid, { link, meta: copy })
    link._join(cid, copy)
  }

  /**
   * Take a client out of its gate. The gate gets `left` with `reason`; link.when.left does not fire.
   * @param {string} cid
   * @param {WSE_REASON|string} [reason]
   */
  unforward (cid, reason = WSE_REASON.BY_SERVER) {
    const route = this._routes.get(cid)
    if (!route) return
    this._routes.delete(cid)
    route.link._leave(cid, String(reason))
  }

  /**
   * Send message to the client by Id.
   * @param {string} cid Client ID
   * @param {string} type message type
   * @param {*} [payload] optional payload
   */
  send (cid, type, payload) {
    const client = this.clients.get(cid)
    if (client) {
      client.send(type, payload)
    }
  }
}

export class WseIdentity {
  /**
   * Represents a validated user identity that can have multiple connections (devices).
   * This is created after successful authentication and holds the resolved client ID.
   *
   * Architecture:
   * - client = WseIdentity (this class - represents an authenticated user)
   * - client.conns = Map of WseConnection (user's devices/connections)
   * - conn.client = WseIdentity (back-reference to this user)
   *
   * Note: Original authentication data (tokens, etc.) is available on individual
   * connections via `conn.identity`, not stored here.
   *
   * @param {object} params - Identity parameters
   * @param {string} params.cid - Resolved client identifier (e.g., user ID, account ID)
   * @param {object} [params.meta={}] - Additional metadata from connection
   * @param {WseServer} server - WSE server instance
   */
  constructor ({ cid, meta = {} }, server) {
    /** @type {string} Client identifier */
    this.cid = cid

    /** @type {Map<string, WseConnection>} Active connections for this user (devices) */
    this.conns = new Map()

    /** @type {object} Additional metadata */
    this.meta = meta

    /** @type {WseServer} Parent server instance */
    Object.defineProperty(this, 'server', { enumerable: false, value: server })
  }

  /**
   * Add connection to the identity.
   * @param {WseConnection} conn
   * @returns {WseIdentity}
   * @private
   */
  _conn_add (conn) {
    conn._identify_as(this)

    this.conns.set(conn.conn_id, conn)
    if (this.server.connPerUser < this.conns.size) {
      const key_to_delete = this.conns[Symbol.iterator]().next().value[0]
      this._conn_drop(key_to_delete, 1000, WSE_REASON.CLIENTS_CONCURRENCY)
    }
    return this
  }

  /**
   * Drop connection by it's ID.
   * @param {string} id
   * @param {number} [code] - WebSocket close code
   * @param {WSE_REASON|string} [reason]
   * @private
   */
  _conn_drop (id, code = 1000, reason = WSE_REASON.BY_SERVER) {
    const conn = this.conns.get(id)

    if (!conn) throw new WseError(WSE_ERROR.NO_CLIENT_CONNECTION, { id })

    conn._clear_auth_timer()
    conn._unlisten()
    conn._flush()

    if (conn.readyState === WebSocket.CONNECTING || conn.readyState === WebSocket.OPEN) {
      conn.ws_conn.close(code, reason)
    }

    this.conns.delete(id)

    this.server.disconnected.emit(conn, code, String(reason))

    if (this.conns.size === 0) {
      this.server.dropClient(this.cid, reason, code)
    }
  }

  /**
   * Send a message to all connections of this user (all their devices).
   * @param {string} type - Message type identifier
   * @param {*} [payload] - Message payload data
   * @example
   * // Send to all user's devices
   * server.when.joined((client, meta) => {
   *   // client = WseIdentity, client.conns = Map of WseConnection
   *   client.send('welcome', { message: 'Hello from all devices!' })
   * })
   */
  send (type, payload) {
    this._send_packed(this.server.protocol.pack({ type, payload }))
  }

  /**
   * Send an already-serialized frame to all open connections of this user.
   * @param {string|Buffer|ArrayBuffer} packed - Pre-packed message produced by protocol.pack()
   * @private
   */
  _send_packed (packed) {
    for (const conn of this.conns.values()) {
      if (conn.readyState !== WebSocket.OPEN) continue
      conn._send_packed(packed)
    }
  }

  /**
   * Drop all connections for this client identity.
   * @param {WSE_REASON|string} [reason] - Reason for dropping connections
   */
  drop (reason = WSE_REASON.BY_SERVER) {
    for (const key of this.conns.keys()) {
      this._conn_drop(key, 1000, reason)
    }
  }
}

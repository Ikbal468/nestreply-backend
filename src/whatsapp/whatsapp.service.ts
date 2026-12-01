import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { WhatsappAuth } from './entities/whatsapp-auth.entity';
import { WASocket } from '@whiskeysockets/baileys';
import { loadEsm } from 'load-esm';
import pino from 'pino';

// ============================================================================
// 🤖 BOT CONFIGURATION 🤖
// Modify these variables to change how the bot behaves.
// ============================================================================
interface SessionBotConfig {
  ownerName: string;
  enableAutoReply: boolean;
  targetNumbers?: string[];
  autoReplyText?: string;
}

const DEFAULT_IQBAL_REPLY_TEXT = "🤖 *Iqbal's WhatsApp Bot* 🤖\n\nHello there! I am Iqbal's custom-built automated assistant. Iqbal is currently busy (likely gaming or working) and cannot come to his phone right now.\n\nYour message has been safely received. He will reply to you as soon as he is free, so please wait for a while and kindly do not spam messages!";

const SESSION_CONFIGS: Record<string, SessionBotConfig> = {
  // Iqbal's two sessions
  bot1: {
    ownerName: 'Iqbal',
    enableAutoReply: true,
    targetNumbers: ['60183894638', '601170000320', '60103871227'],
    autoReplyText: DEFAULT_IQBAL_REPLY_TEXT,
  },
  bot2: {
    ownerName: 'Iqbal',
    enableAutoReply: true,
    targetNumbers: ['60183894638', '601170000320', '60103871227'],
    autoReplyText: DEFAULT_IQBAL_REPLY_TEXT,
  },
  // Ajiq's session - Anti-Delete ONLY (no auto-reply)
  ajiq: {
    ownerName: 'Ajiq',
    enableAutoReply: false,
  },
};

const DEBOUNCE_DELAY_MS = 5000;
const HUMAN_MUTE_DURATION_MS = 60 * 60 * 1000; // 1 hour in milliseconds
const BOT_COOLDOWN_DURATION_MS = 60 * 60 * 1000; // 1 hour in milliseconds
// ============================================================================

@Injectable()
export class WhatsappService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WhatsappService.name);

  private baileys: typeof import('@whiskeysockets/baileys');
  
  // Multi-Tenant Maps
  private sockets = new Map<string, WASocket>();
  private connectedNumbers = new Map<string, string>();
  private reconnectTimers = new Map<string, NodeJS.Timeout>();
  private reconnectAttempts = new Map<string, number>();
  private readonly maxReconnectAttempts = 5;
  private debounceTimers = new Map<string, NodeJS.Timeout>();
  private humanMuteTimers = new Map<string, NodeJS.Timeout>();
  private botCooldownTimers = new Map<string, NodeJS.Timeout>();
  private botMessageIds = new Set<string>();

  // Anti-Delete Message Cache (stores recent messages)
  private messageCache = new Map<string, any>();

  private normalizeNumber(input: string) {
    if (!input) return '';
    const digits = String(input).replace(/\D/g, '');
    return digits;
  }

  constructor(
    @InjectRepository(WhatsappAuth)
    private readonly authRepo: Repository<WhatsappAuth>,
  ) {}

  async onModuleInit() {
    this.baileys = await loadEsm<typeof import('@whiskeysockets/baileys')>('@whiskeysockets/baileys');
    this.restoreAllSessions();
  }

  async onModuleDestroy() {
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    for (const [sessionId, sock] of this.sockets.entries()) {
      await sock.end(undefined);
    }
    this.sockets.clear();
  }

  private async restoreAllSessions() {
    try {
      const allCreds = await this.authRepo.createQueryBuilder('auth')
        .where("auth.id LIKE :id", { id: '%:creds' })
        .getMany();

      for (const cred of allCreds) {
        const sessionId = cred.id.replace(':creds', '');
        this.logger.log(`Restoring session for: ${sessionId}`);
        this.connectToWhatsApp(sessionId);    // need to comment to avoid restarting server at production
      }
    } catch (error) {
      this.logger.error('Error restoring sessions:', (error as Error).message);
    }
  }

  private async clearDbAuth(sessionId: string) {
    try {
      await this.authRepo.createQueryBuilder()
        .delete()
        .from(WhatsappAuth)
        .where("id LIKE :id", { id: `${sessionId}:%` })
        .execute();
      this.logger.log(`✅ Authentication data cleared for ${sessionId}`);
    } catch (error) {
      this.logger.error(`❌ Error clearing auth data for ${sessionId}:`, (error as Error).message);
    }
  }

  private async useTypeOrmAuthState(sessionId: string) {
    const { initAuthCreds, BufferJSON } = this.baileys;
    
    let creds: any;
    const credsData = await this.authRepo.findOne({ where: { id: `${sessionId}:creds` } });
    if (credsData && credsData.value) {
      creds = JSON.parse(credsData.value, BufferJSON.reviver);
    } else {
      creds = initAuthCreds();
    }

    return {
      state: {
        creds,
        keys: {
          get: async (type: string, ids: string[]) => {
            const data: { [key: string]: any } = {};
            for (const id of ids) {
              const key = `${sessionId}:${type}-${id}`;
              const row = await this.authRepo.findOne({ where: { id: key } });
              if (row && row.value) {
                data[id] = JSON.parse(row.value, BufferJSON.reviver);
              }
            }
            return data;
          },
          set: async (data: any) => {
            const tasks: Promise<any>[] = [];
            for (const category in data) {
              for (const id in data[category]) {
                const value = data[category][id];
                const key = `${sessionId}:${category}-${id}`;
                if (value) {
                  const entity = new WhatsappAuth();
                  entity.id = key;
                  entity.value = JSON.stringify(value, BufferJSON.replacer);
                  tasks.push(this.authRepo.save(entity));
                } else {
                  tasks.push(this.authRepo.delete({ id: key }));
                }
              }
            }
            await Promise.all(tasks);
          },
        },
      },
      saveCreds: async () => {
        const entity = new WhatsappAuth();
        entity.id = `${sessionId}:creds`;
        entity.value = JSON.stringify(creds, BufferJSON.replacer);
        await this.authRepo.save(entity);
      },
    };
  }

  async connectToWhatsApp(sessionId: string) {
    if (this.sockets.has(sessionId)) {
      this.logger.warn(`Session ${sessionId} is already connected or connecting.`);
      return;
    }

    const { makeWASocket, DisconnectReason, fetchLatestWaWebVersion } = this.baileys;

    const authState = await this.useTypeOrmAuthState(sessionId);

    let version: [number, number, number] = [2, 3000, 1056633114];
    const envVersion = process.env.WHATSAPP_WA_VERSION;
    if (envVersion) {
      const parts = envVersion.split(/[.,]/).map(Number);
      if (parts.length === 3 && parts.every((n) => !Number.isNaN(n))) {
        version = parts as [number, number, number];
        this.logger.log(`Using WHATSAPP_WA_VERSION from env: ${version.join('.')}`);
      }
    } else {
      try {
        const waVersion = await fetchLatestWaWebVersion({});
        const v = waVersion?.version;
        if (v && v.join('.') !== '2.3000.1043857760') {
          version = v;
          this.logger.log(`Using WA Web v${version.join('.')}`);
        } else {
          this.logger.warn(`fetchLatestWaWebVersion returned stale/empty (${v?.join('.')}); using fallback v${version.join('.')}`);
        }
      } catch (e) {
        this.logger.warn(`fetchLatestWaWebVersion failed: ${(e as Error).message}; using fallback v${version.join('.')}`);
      }
    }

    const sock = makeWASocket({
      version,
      auth: authState.state,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      logger: pino({ level: 'silent' }) as any,
      getMessage: async (key: any) => {
        if (key && key.id) {
          const cached = this.messageCache.get(key.id);
          if (cached && cached.message) {
            return cached.message;
          }
        }
        return undefined;
      },
      retryRequestDelayMs: 250,
      maxMsgRetryCount: 5,
    });

    this.sockets.set(sessionId, sock);

    sock.ev.on('creds.update', authState.saveCreds);

    sock.ev.on('connection.update', async (update: any) => {
      const { connection, lastDisconnect } = update;

      if (connection === 'close') {
        const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const attempts = this.reconnectAttempts.get(sessionId) ?? 0;
        const shouldReconnect = !isLoggedOut && attempts < this.maxReconnectAttempts;
        this.logger.log(`Connection closed for ${sessionId}. Status: ${statusCode}. Reconnecting: ${shouldReconnect}`);

        this.sockets.delete(sessionId);

        if (shouldReconnect) {
          const delay = Math.min(2000 * Math.pow(2, attempts), 30000);
          this.reconnectAttempts.set(sessionId, attempts + 1);
          this.logger.log(`🔄 Reconnecting ${sessionId} in ${delay / 1000} seconds (attempt ${attempts + 1}/${this.maxReconnectAttempts})...`);
          const existingTimer = this.reconnectTimers.get(sessionId);
          if (existingTimer) clearTimeout(existingTimer);
          this.reconnectTimers.set(
            sessionId,
            setTimeout(() => {
              this.reconnectTimers.delete(sessionId);
              this.connectToWhatsApp(sessionId);
            }, delay),
          );
        } else if (isLoggedOut) {
          this.logger.log(`❌ ${sessionId} logged out permanently. Clearing credentials.`);
          this.reconnectAttempts.delete(sessionId);
          this.connectedNumbers.delete(sessionId);
          await this.clearDbAuth(sessionId);
        } else {
          this.logger.error(`❌ Stopped reconnecting ${sessionId} after ${this.maxReconnectAttempts} failed attempts (last status: ${statusCode}).`);
        }
      } else if (connection === 'open') {
        this.logger.log(`✅ ${sessionId} Connected to WhatsApp Successfully!`);
        this.reconnectAttempts.set(sessionId, 0);
        if (sock.user) {
          const id = sock.user.id.split(':')[0];
          this.connectedNumbers.set(sessionId, id);
        }
      }
    });

    sock.ev.on('messages.upsert', async (m: any) => {
      const msg = m.messages[0];
      try {
        if (m.type === 'notify') {
          // Ignore group messages and status broadcasts completely
          if (msg.key.remoteJid?.endsWith('@g.us') || msg.key.remoteJid === 'status@broadcast') return;

          // --- ANTI-DELETE LOGIC ---
          // Save every incoming message to cache (only keep last 500 to avoid memory leak)
          if (msg.key && msg.key.id) {
            this.messageCache.set(msg.key.id, msg);
            if (this.messageCache.size > 500) {
              const firstKey = this.messageCache.keys().next().value;
              if (firstKey) this.messageCache.delete(firstKey);
            }
          }
          
          // Check if this is a delete message (protocolMessage type 0 = REVOKE)
          const isRevoke = msg.message?.protocolMessage?.type === 0 || msg.message?.protocolMessage?.type === 'REVOKE';
          if (isRevoke) {
             const deletedMsgId = msg.message.protocolMessage.key.id;
             const originalMsg = this.messageCache.get(deletedMsgId);
             
             if (originalMsg && msg.key.remoteJid) {
                // Ignore if it was from me
                if (originalMsg.key.fromMe) return;

                // Extract text from original message if it exists
                let deletedText: string | null = null;
                if (originalMsg.message?.conversation) deletedText = originalMsg.message.conversation as string;
                else if (originalMsg.message?.extendedTextMessage?.text) deletedText = originalMsg.message.extendedTextMessage.text as string;
                
                const activeSock = this.sockets.get(sessionId);
                if (activeSock) {
                   const sessionConfig = SESSION_CONFIGS[sessionId] || { ownerName: sessionId, enableAutoReply: false };
                   const callOutText = `🤖 *${sessionConfig.ownerName}'s WhatsApp Bot* 🤖\n\n_System detecting a deleted message..._\n\n${deletedText ? `*Recovered Message:*\n${deletedText}` : '*Recovered Media:*\n(Forwarding below)'}`;
                   
                   await activeSock.sendMessage(msg.key.remoteJid, { text: callOutText });
                   
                   if (!deletedText) {
                      // It was media or something else, try to forward the original message
                      await activeSock.sendMessage(msg.key.remoteJid, { forward: originalMsg });
                   }
                }
             }
             return; // Stop processing this as a normal message
          }
          // --- END ANTI-DELETE LOGIC ---
          


          const remoteJid = msg.key.remoteJid;
          if (!remoteJid) return;

          let senderNumber = this.normalizeNumber(remoteJid.split(':')[0]);
          
          if (remoteJid.includes('@lid')) {
            try {
              const pnJid = await (sock as any)?.signalRepository?.lidMapping?.getPNForLID(remoteJid);
              if (pnJid) {
                senderNumber = this.normalizeNumber(pnJid.split(':')[0]);
              }
            } catch (err) {}
          }

          const sessionConfig = SESSION_CONFIGS[sessionId] || { ownerName: sessionId, enableAutoReply: false };

          // If auto-reply is disabled for this session (e.g. Ajiq), stop here
          if (!sessionConfig.enableAutoReply || !sessionConfig.targetNumbers?.length) {
            return;
          }

          const targetNumbers = sessionConfig.targetNumbers.map(n => this.normalizeNumber(n.trim()));

          this.logger.log(`[TRACE][${sessionId}] Received msg from ${senderNumber} (raw JID: ${remoteJid})`);

          if (!targetNumbers.includes(senderNumber)) {
            return;
          }

          const timerKey = `${sessionId}:${remoteJid}`;

          if (msg.key.fromMe) {
            const msgId = msg.key.id;
            
            if (msgId && this.botMessageIds.has(msgId)) {
               this.botMessageIds.delete(msgId);
               return;
            }

            this.logger.log(`[HUMAN MUTE][${sessionId}] You manually replied to ${senderNumber}. Muting bot for 1 hour!`);
            
            if (this.humanMuteTimers.has(timerKey)) {
              clearTimeout(this.humanMuteTimers.get(timerKey)!);
            }
            if (this.debounceTimers.has(timerKey)) {
              clearTimeout(this.debounceTimers.get(timerKey)!);
              this.debounceTimers.delete(timerKey);
            }
            if (this.botCooldownTimers.has(timerKey)) {
              clearTimeout(this.botCooldownTimers.get(timerKey)!);
              this.botCooldownTimers.delete(timerKey);
            }

            const muteTimer = setTimeout(() => {
              this.logger.log(`[HUMAN MUTE][${sessionId}] 1 hour has passed. Bot is unmuted for ${senderNumber}.`);
              this.humanMuteTimers.delete(timerKey);
            }, HUMAN_MUTE_DURATION_MS);

            this.humanMuteTimers.set(timerKey, muteTimer);
            return;
          }

          if (this.humanMuteTimers.has(timerKey)) {
            this.logger.log(`[HUMAN MUTE][${sessionId}] Ignoring message from ${senderNumber}. Human mute active.`);
            return;
          }

          if (this.botCooldownTimers.has(timerKey)) {
            this.logger.log(`[BOT COOLDOWN][${sessionId}] Ignoring message from ${senderNumber}. Bot cooldown active.`);
            return;
          }

          let text: string | null = null;
          if (msg.message?.conversation) text = msg.message.conversation as string;
          else if (msg.message?.extendedTextMessage?.text)
            text = msg.message.extendedTextMessage.text as string;

          this.logger.log(`[DEBUG][${sessionId}] Whitelisted message from ${senderNumber}. Text: ${text}`);

          if (!text && !msg.message) return;

          if (this.debounceTimers.has(timerKey)) {
            clearTimeout(this.debounceTimers.get(timerKey)!);
          }

          const delayMs = DEBOUNCE_DELAY_MS;
          const autoReplyText = sessionConfig.autoReplyText || DEFAULT_IQBAL_REPLY_TEXT;

          const timer = setTimeout(async () => {
            this.logger.log(`[${sessionId}] Debounce finished for ${senderNumber}, sending auto-reply.`);
            const activeSock = this.sockets.get(sessionId);
            if (activeSock) {
              const sentMsg = await activeSock.sendMessage(remoteJid, { text: autoReplyText });
              if (sentMsg?.key?.id) {
                this.botMessageIds.add(sentMsg.key.id);
              }

              // Set the bot cooldown timer after sending
              const cooldownTimer = setTimeout(() => {
                this.logger.log(`[BOT COOLDOWN][${sessionId}] 1 hour has passed. Bot cooldown finished for ${senderNumber}.`);
                this.botCooldownTimers.delete(timerKey);
              }, BOT_COOLDOWN_DURATION_MS);
              this.botCooldownTimers.set(timerKey, cooldownTimer);
            }
            this.debounceTimers.delete(timerKey);
          }, delayMs);

          this.debounceTimers.set(timerKey, timer);
        }
      } catch (e) {
        this.logger.error(`Error processing incoming message on ${sessionId}:`, (e as Error).message);
      }
    });
  }

  async requestPairingCode(sessionId: string, phoneNumber: string): Promise<{ success: boolean; code?: string; message: string }> {
    let sock = this.sockets.get(sessionId);
    
    if (!sock) {
      await this.connectToWhatsApp(sessionId);
      await new Promise(resolve => setTimeout(resolve, 1500));
      sock = this.sockets.get(sessionId);
    }

    if (!sock) {
      return { success: false, message: 'Failed to initialize session.' };
    }

    if (this.connectedNumbers.get(sessionId)) {
      return { success: false, message: `Session ${sessionId} is already connected to WhatsApp.` };
    }

    try {
      const normalizedNumber = this.normalizeNumber(phoneNumber);
      this.logger.log(`Requesting pairing code for ${normalizedNumber} on session ${sessionId}...`);
      
      const code = await sock.requestPairingCode(normalizedNumber);
      this.logger.log(`Pairing code generated for ${sessionId}: ${code}`);
      
      return { 
        success: true, 
        code, 
        message: 'Pairing code generated. Please enter this code in your WhatsApp app (Linked Devices -> Link with Phone Number).' 
      };
    } catch (error) {
      this.logger.error(`Failed to request pairing code for ${sessionId}`, (error as Error).message);
      return { success: false, message: 'Failed to request pairing code. Ensure the server is waiting for authentication.' };
    }
  }

  getStatus(sessionId: string) {
    const sock = this.sockets.get(sessionId);
    return {
      sessionId,
      connected: !!sock,
      number: this.connectedNumbers.get(sessionId) || null,
    };
  }

  async logout(sessionId: string) {
    const sock = this.sockets.get(sessionId);
    if (sock) {
      await sock.logout();
      this.logger.log(`Logging out session ${sessionId} from WhatsApp...`);
      return { success: true, message: `Logged out session ${sessionId} successfully.` };
    }
    return { success: false, message: `Session ${sessionId} not connected.` };
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async handleKeepAlive() {
    try {
      this.logger.log('Pinging Render to keep service awake...');
      await fetch('https://nestreply-backend.onrender.com/whatsapp/status?sessionId=system_ping');
    } catch (error) {
      this.logger.error('Failed to ping Render', (error as Error).message);
    }
  }
}

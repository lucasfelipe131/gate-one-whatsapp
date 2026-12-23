import { dirname, join } from 'node:path';

// Keep the journal beside the authentication directory on the same volume.
// Match WhatsAppBot's default without moving or changing its session files.
export function deliveryJournalDirectory(authDirectory) {
  return join(dirname(authDirectory || '/data/whatsapp-auth'), 'whatsapp-deliveries');
}

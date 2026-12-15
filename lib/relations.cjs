// Reply + mention. Target dan roster datang dari config.json, bukan hardcode.
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function makeRelations({ targetId, roster }) {
  const target = targetId == null ? null : String(targetId);
  const patterns = roster.map(([id, name]) => [Number(id), new RegExp(`@${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`, 'iu')]);
  return function extractRelations(m, resolveSender = () => null) {
    const text = typeof m.message === 'string' ? m.message : '';
    const reply = m.replyMessage && typeof m.replyMessage === 'object' ? m.replyMessage : null;
    const replyId = m.reply_id || reply?.message_id || null;
    const replySender = reply?.senderId ?? reply?.senderData?.user_id ?? (replyId ? resolveSender(replyId) : null);
    const mentioned = patterns.filter(([, re]) => re.test(text)).map(([id]) => id);
    return {
      reply_id: replyId,
      reply_sender_id: replySender,
      reply_to_target: target == null ? null : (replyId ? (replySender == null ? null : String(replySender) === target) : false),
      reply_message: reply ? { message_id: reply.message_id ?? replyId, sender_id: replySender, text: typeof reply.message === 'string' ? reply.message : null, sent_at: reply.createdAt ?? null } : null,
      mention_target_text: target == null ? null : mentioned.includes(Number(target)),
      mentioned_roster_ids: mentioned,
      mention_all: /@all\b/i.test(text),
      target_sender_id: target == null ? null : Number(target)
    };
  };
}
module.exports = { makeRelations };

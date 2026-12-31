export interface MessageItem {
  title: string;
  title_edited_by_user: boolean;
  content_type: string;
  organisation: string | null;
  source_name: string | null;
  intention: string | null;
  unreadable: boolean;
  saved_on: string; // already formatted in the user's timezone
}

const shorten = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`);

function name(item: MessageItem): string {
  const { title, organisation: org } = item;
  const addOrg = org && item.content_type === 'job_opportunity' && !item.title_edited_by_user
    && !title.toLowerCase().includes(org.toLowerCase());
  return shorten(addOrg ? `${title} at ${org}` : title, 100);
}

/** Fixed templates, never AI. The user's intention is quoted, never reworded or guessed. */
export function reminderMessage(items: [MessageItem, ...MessageItem[]]): { title: string; body: string } {
  const [first] = items;
  if (items.length > 1) {
    return { title: `${items.length} saved things are waiting`, body: `${name(first)}, and ${items.length - 1} more` };
  }
  if (first.intention) return { title: name(first), body: `You wrote: “${shorten(first.intention, 140)}”` };
  if (first.unreadable && !first.title_edited_by_user) {
    return { title: 'Remember this link?', body: `Saved from ${first.source_name ?? 'the web'} on ${first.saved_on}` };
  }
  return { title: 'Remember this?', body: name(first) + (first.source_name ? `, saved from ${first.source_name}` : '') };
}

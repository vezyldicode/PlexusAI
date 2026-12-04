interface ModelOption { id: string; label: string; note?: string }

export function modelChoices(list: ModelOption[], inherited?: string, stored?: string) {
  const options = [...list];
  for (const id of [inherited, stored]) {
    if (id && !options.some(o => o.id.toLowerCase() === id.toLowerCase())) options.push({ id, label: id });
  }
  if (!inherited) options.unshift({ id: '', label: 'Default' });
  const value = (stored || inherited || '').toLowerCase();
  return {
    selected: options.findIndex(o => o.id.toLowerCase() === value),
    choices: options.map(o => {
      const isDefault = o.id.toLowerCase() === inherited?.toLowerCase();
      return { label: o.label, title: o.note, isDefault, value: isDefault ? undefined : o.id || undefined };
    }),
  };
}

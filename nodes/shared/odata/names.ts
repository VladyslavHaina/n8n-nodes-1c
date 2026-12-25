// The names of linked records. 1C returns the text of any field as <field>____Presentation, and *____Presentation
// asks for all of them at once; the node returns those of links as <link>_Name, next to <link>_Key.
const PRESENTATION = '____Presentation';

export const NAME_SUFFIX = '_Name';
export const ALL_NAMES = `*${PRESENTATION}`;

/** Fields that point to other records, without _Key: a GUID X_Key, or an X with an X_Type beside it. */
export function linksOf(fields: Map<string, string>): string[] {
	const links: string[] = [];
	for (const [name, type] of fields) {
		if (type === 'Edm.Guid' && name.endsWith('_Key') && name !== 'Ref_Key') {
			links.push(name.slice(0, -'_Key'.length));
		} else if (fields.has(`${name}_Type`)) links.push(name);
	}
	return links;
}

/** The link that a chosen field such as Контрагент_Name names; undefined for a real field of that name. */
export function linkOfName(name: string, fields: Map<string, string>): string | undefined {
	if (fields.has(name) || !name.endsWith(NAME_SUFFIX)) return undefined;
	const link = name.slice(0, -NAME_SUFFIX.length);
	return fields.has(`${link}_Key`) || fields.has(`${link}_Type`) ? link : undefined;
}

export function nameField(link: string): string {
	return link + PRESENTATION;
}

/** The chosen fields as 1C knows them; with `names`, the name of each chosen link too. */
export function withNameFields(
	chosen: string[],
	fields: Map<string, string>,
	names: boolean,
): string[] {
	const links = new Set(linksOf(fields));
	return chosen.flatMap((field) => {
		const named = linkOfName(field, fields);
		if (named !== undefined) return [nameField(named)];
		const link = field.endsWith('_Key') ? field.slice(0, -'_Key'.length) : field;
		return names && links.has(link) ? [field, nameField(link)] : [field];
	});
}

// What 1C writes for a record that is gone, or that the user may not read: its table and key, of no use as a name.
const NO_RECORD = /^<(?:Объект не найден|Object not found)>/;

function nameOf(text: unknown): unknown {
	return text === '' || (typeof text === 'string' && NO_RECORD.test(text)) ? null : text;
}

/** The row with <link>_Name after each link, and without the other texts 1C sent. */
export function withNames(
	row: Record<string, unknown>,
	fields: Map<string, string>,
): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	for (const [name, value] of Object.entries(row)) {
		if (name.endsWith(PRESENTATION) || (name === 'Presentation' && !fields.has(name))) continue;
		result[name] = value;
		const link = name.endsWith('_Key')
			? name.slice(0, -'_Key'.length)
			: name.endsWith('_Type')
				? name.slice(0, -'_Type'.length)
				: undefined;
		const text = link === undefined ? undefined : row[nameField(link)];
		if (text !== undefined && !fields.has(link + NAME_SUFFIX)) {
			result[link + NAME_SUFFIX] = nameOf(text);
		}
	}
	// A name chosen without its key.
	for (const [name, value] of Object.entries(row)) {
		const link = name.endsWith(PRESENTATION) ? name.slice(0, -PRESENTATION.length) : '';
		const chosen = link + NAME_SUFFIX;
		if (chosen in result || linkOfName(chosen, fields) === undefined) continue;
		result[chosen] = nameOf(value);
	}
	return result;
}

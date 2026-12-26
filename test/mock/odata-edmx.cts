// $metadata of the mock 1C server, generated from the model in the shape a real 1C publication serves.

import type { MockModel, MockType } from './odata-model.cjs';
import { MODEL } from './odata-model.cjs';

const NS = 'StandardODATA';

export function escapeXml(text: string): string {
	const entities: Record<string, string> = {
		'&': '&amp;',
		'<': '&lt;',
		'>': '&gt;',
		'"': '&quot;',
		"'": '&apos;',
	};
	return text.replace(/[&<>"']/g, (c) => entities[c]);
}

function navigationName(keyField: string): string {
	return keyField.replace(/_Key$/, '');
}

function typeXml(type: MockType): string[] {
	const tag = type.complex ? 'ComplexType' : 'EntityType';
	const lines = [
		`      <${tag} Name="${escapeXml(type.name)}"${type.openType ? ' OpenType="true"' : ''}>`,
	];
	if (!type.complex) {
		lines.push(
			'        <Key>',
			...type.keys.map((k) => `          <PropertyRef Name="${escapeXml(k)}"/>`),
			'        </Key>',
		);
	}
	for (const p of type.properties) {
		lines.push(
			`        <Property Name="${escapeXml(p.name)}" Type="${escapeXml(p.type)}" Nullable="${p.nullable}"/>`,
		);
	}
	if (!type.complex) {
		for (const p of type.properties.filter((prop) => prop.target)) {
			const nav = escapeXml(navigationName(p.name));
			const relationship = `${NS}.${escapeXml(type.name)}_${nav}`;
			lines.push(
				`        <NavigationProperty Name="${nav}" Relationship="${relationship}" FromRole="Begin" ToRole="End"/>`,
			);
		}
	}
	lines.push(`      </${tag}>`);
	return lines;
}

function associations(type: MockType): string[] {
	if (type.complex) return [];
	return type.properties
		.filter((p) => p.target)
		.flatMap((p) => [
			`      <Association Name="${escapeXml(type.name)}_${escapeXml(navigationName(p.name))}">`,
			`        <End Role="Begin" Type="${NS}.${escapeXml(type.name)}" Multiplicity="*"/>`,
			`        <End Role="End" Type="${NS}.${escapeXml(p.target ?? '')}" Multiplicity="0..1"/>`,
			'      </Association>',
		]);
}

/** The EDMX document; with `minBytes`, filler complex types make it at least that large (for size tests). */
export function edmx(model: MockModel, minBytes = 0): string {
	const types = [...model.types.values()];
	const head = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<edmx:Edmx xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" Version="1.0">',
		'  <edmx:DataServices xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata" m:DataServiceVersion="3.0" m:MaxDataServiceVersion="3.0">',
		`    <Schema xmlns="http://schemas.microsoft.com/ado/2009/11/edm" Namespace="${NS}">`,
		...types.filter((t) => !t.complex).flatMap(typeXml),
		...types.filter((t) => t.complex).flatMap(typeXml),
		...model.enums.flatMap((e) => [
			`      <EnumType Name="${escapeXml(e.name)}" UnderlyingType="Edm.Int32">`,
			...e.members.map((m) => `        <Member Name="${escapeXml(m)}"/>`),
			'      </EnumType>',
		]),
		...types.flatMap(associations),
	];
	const container = [
		'      <EntityContainer Name="EnterpriseV8" m:IsDefaultEntityContainer="true">',
		...[...model.sets.keys()].map(
			(s) => `        <EntitySet Name="${escapeXml(s)}" EntityType="${NS}.${escapeXml(s)}"/>`,
		),
		...model.functions.flatMap((f) => [
			`        <FunctionImport Name="${f.name}" IsBindable="true" IsSideEffecting="${f.sideEffecting}"` +
				(f.returnType ? ` ReturnType="Collection(${NS}.${escapeXml(f.returnType)})">` : '>'),
			`          <Parameter Name="bindingParameter" Type="${NS}.${escapeXml(f.binding)}"/>`,
			...f.params.map((p) => `          <Parameter Name="${p.name}" Type="${p.type}"/>`),
			'        </FunctionImport>',
		]),
		'      </EntityContainer>',
		'    </Schema>',
		'  </edmx:DataServices>',
		'</edmx:Edmx>',
	];
	let size = Buffer.byteLength(head.concat(container).join('\n'), 'utf8');
	for (let n = 1; size < minBytes; n += 1) {
		const filler = `      <ComplexType Name="Padding_${n}"><Property Name="Value" Type="Edm.String" Nullable="true"/></ComplexType>`;
		head.push(filler);
		size += filler.length + 1;
	}
	return head.concat(container).join('\n');
}

/** The metadata of the simulator with one more object, for kinds that it does not have. */
export function edmxWith(name: string, fields: Record<string, string>): string {
	const added: MockType = {
		name,
		keys: ['Ref_Key'],
		properties: Object.entries({ Ref_Key: 'Edm.Guid', ...fields }).map(([field, type]) => ({
			name: field,
			type,
			nullable: true,
		})),
		openType: false,
		complex: false,
	};
	return edmx({
		...MODEL,
		types: new Map([...MODEL.types, [name, added]]),
		sets: new Map([...MODEL.sets, [name, { name, kind: 'catalog' }]]),
	});
}

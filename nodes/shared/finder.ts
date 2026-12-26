import type { ClientContext, ODataModel } from './types';

export interface StockPlan {
	kind: 'register';
	set: string;
	title: string;
	items: string;
	item: string;
	quantity: string;
	minus: string[];
	warehouse?: string;
	warehouses?: string;
	company?: string;
	companies?: string;
}

export interface AccountPlan {
	kind: 'accounts';
	set: string;
	title: string;
	items: string;
	quantity: string;
	accounts: string[];
	analytic: string;
	company?: string;
	companies?: string;
}

export interface PricePlan {
	set: string;
	title: string;
	items: string;
	item: string;
	price: string;
	type?: string;
	types?: string;
	currency?: string;
	vat?: string;
	valid?: string;
	pack?: string;
	dated: boolean;
}

export interface Option {
	name: string;
	value: string;
}

export interface ServiceMark {
	field: string;
	values: Array<string | boolean>;
}

/** Best first; `taken` only when exactly one fits. */
export interface Choice<P> {
	plans: P[];
	taken?: P;
}

export interface Findings {
	items?: string;
	stock: Choice<StockPlan | AccountPlan>;
	prices: Choice<PricePlan>;
	services: ServiceMark[];
	search: string[];
	companies: Option[];
	priceTypes: Option[];
	currency?: string;
}

/** Finds where this 1C keeps its products, stock and prices. */
export const findProducts: (
	ctx: ClientContext,
	model: ODataModel,
) => Promise<Findings> = async () => {
	throw new Error('Not built yet');
};

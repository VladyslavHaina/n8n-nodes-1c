import type {
	ILoadOptionsFunctions,
	INodeListSearchResult,
	INodePropertyOptions,
	ResourceMapperFields,
} from 'n8n-workflow';

type ListSearch = (
	this: ILoadOptionsFunctions,
	filter?: string,
	paginationToken?: string,
) => Promise<INodeListSearchResult>;
type LoadOptions = (this: ILoadOptionsFunctions) => Promise<INodePropertyOptions[]>;
type Mapping = (this: ILoadOptionsFunctions) => Promise<ResourceMapperFields>;

const notBuilt = async (): Promise<never> => {
	throw new Error('Not built yet');
};

export const listSearch = {
	searchObjects: notBuilt as ListSearch,
	searchRecords: notBuilt as ListSearch,
	searchSources: notBuilt as ListSearch,
	searchSourceRecords: notBuilt as ListSearch,
	searchFields: notBuilt as ListSearch,
	searchRegisters: notBuilt as ListSearch,
	searchWritableRegisters: notBuilt as ListSearch,
	searchRegisterFields: notBuilt as ListSearch,
	searchReports: notBuilt as ListSearch,
	searchReportFields: notBuilt as ListSearch,
	searchDescribable: notBuilt as ListSearch,
};

export const loadOptions = {
	getObjects: notBuilt as LoadOptions,
	getReadableFields: notBuilt as LoadOptions,
	getStringFields: notBuilt as LoadOptions,
	getTables: notBuilt as LoadOptions,
	getPrintForms: notBuilt as LoadOptions,
	getLanguages: notBuilt as LoadOptions,
	getProductFields: notBuilt as LoadOptions,
	getWarehouses: notBuilt as LoadOptions,
	getRegisterTables: notBuilt as LoadOptions,
	getDimensions: notBuilt as LoadOptions,
	getReadableRegisterFields: notBuilt as LoadOptions,
	getReportSettings: notBuilt as LoadOptions,
	getCommands: notBuilt as LoadOptions,
	getUnpublished: notBuilt as LoadOptions,
};

export const resourceMapping = {
	getRecordColumns: notBuilt as Mapping,
	getProductSettings: notBuilt as Mapping,
	getRowColumns: notBuilt as Mapping,
	getRowKeys: notBuilt as Mapping,
};

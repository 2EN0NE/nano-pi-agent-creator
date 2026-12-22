export type BenchGroup = 'zh' | 'en' | 'mixed';

export interface ModelSample {
	id: string;
	group: BenchGroup;
	material: string;
	expectAny: string[];
}

export const modelSamples: ModelSample[] = [
	{
		id: 'zh-model-test',
		group: 'zh',
		material: '以后提交前都要先运行全部单元测试。',
		expectAny: ['测试'],
	},
	{
		id: 'zh-model-pref',
		group: 'zh',
		material: '以后回答请优先使用中文说明。',
		expectAny: ['中文'],
	},
	{
		id: 'en-model-test',
		group: 'en',
		material: 'Always run the full unit test suite before committing.',
		expectAny: ['test', '测试'],
	},
	{
		id: 'mixed-model-vitest',
		group: 'mixed',
		material: '这个项目单测默认用 Vitest，提交前跑一遍。',
		expectAny: ['Vitest', '测试'],
	},
];

export interface PairSample {
	id: string;
	group: BenchGroup;
	a: string;
	b: string;
	same: boolean;
}

export interface RetrievalSample {
	id: string;
	group: BenchGroup;
	query: string;
	target: string;
	distractors: string[];
}

export const pairSamples: PairSample[] = [
	{
		id: 'zh-same-test',
		group: 'zh',
		a: '提交前先运行全部单元测试',
		b: '提交代码前先运行完整单元测试',
		same: true,
	},
	{
		id: 'zh-same-tab',
		group: 'zh',
		a: '回复时优先使用中文说明',
		b: '回答时优先用中文进行说明',
		same: true,
	},
	{
		id: 'zh-diff-api',
		group: 'zh',
		a: '测试环境的 API 地址放在本地配置中',
		b: '这个项目使用 API 密钥进行身份验证',
		same: false,
	},
	{
		id: 'zh-diff-db',
		group: 'zh',
		a: '开发数据库使用本地文件存储',
		b: '生产数据库部署在独立服务器',
		same: false,
	},
	{
		id: 'en-same-test',
		group: 'en',
		a: 'run all unit tests before committing changes',
		b: 'run the complete unit test suite before every commit',
		same: true,
	},
	{
		id: 'en-same-reply',
		group: 'en',
		a: 'reply in Chinese by default',
		b: 'use Chinese for replies by default',
		same: true,
	},
	{
		id: 'en-diff-api',
		group: 'en',
		a: 'the staging API endpoint is configured locally',
		b: 'the project uses API keys for authentication',
		same: false,
	},
	{
		id: 'mixed-same-vitest',
		group: 'mixed',
		a: '单元测试默认使用 Vitest 运行',
		b: '这个项目常用 Vitest 跑单元测试',
		same: true,
	},
	{
		id: 'mixed-same-api',
		group: 'mixed',
		a: 'API 服务部署在本地 Docker 里',
		b: '本地 Docker 启动 API 服务',
		same: true,
	},
	{
		id: 'mixed-diff-api',
		group: 'mixed',
		a: 'API 文档放在项目 wiki 页面',
		b: 'API 密钥通过环境变量注入',
		same: false,
	},
];

export const retrievalSamples: RetrievalSample[] = [
	{
		id: 'zh-retrieve-test',
		group: 'zh',
		query: '单元测试怎么跑',
		target: '提交前先运行全部单元测试',
		distractors: ['生产数据库部署在独立服务器', '回复时优先使用中文说明'],
	},
	{
		id: 'zh-retrieve-api',
		group: 'zh',
		query: 'API 地址在哪里配置',
		target: '测试环境的 API 地址放在本地配置中',
		distractors: ['这个项目使用 API 密钥进行身份验证', '提交前先运行全部单元测试'],
	},
	{
		id: 'en-retrieve-test',
		group: 'en',
		query: 'how to run unit tests',
		target: 'run all unit tests before committing changes',
		distractors: [
			'reply in Chinese by default',
			'the staging API endpoint is configured locally',
		],
	},
	{
		id: 'mixed-retrieve-vitest',
		group: 'mixed',
		query: 'Vitest 单元测试配置',
		target: '单元测试默认使用 Vitest 运行',
		distractors: ['API 服务部署在本地 Docker 里', 'API 密钥通过环境变量注入'],
	},
];

export const dateSamples = [
	{ id: 'iso', text: '2026-12-20 记录', expect: '2026-12-20' },
	{ id: 'zh-date', text: '2026年12月3日决定', expect: '2026-12-03' },
];

export const tagSamples = [
	{ input: ['中文标签', 'API_key', '全角，标签'], expectInclude: '中文标签' },
];

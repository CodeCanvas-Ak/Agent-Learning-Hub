export const DEMO_TOOL_CATALOG = Object.freeze(
	[
		{
			name: "workspace_list",
			label: "项目文件",
			description: "列出这个演示项目中允许读取的源码、测试和说明文件。",
		},
		{
			name: "workspace_read",
			label: "读取文件",
			description: "读取项目边界内的单个文本文件，并限制文件大小。",
		},
		{
			name: "workspace_search",
			label: "搜索文本",
			description: "在允许读取的项目文件中执行受限的字面量搜索。",
		},
		{
			name: "text_stats",
			label: "文本统计",
			description: "在内存中统计文本的字符、词语和行数，不访问文件系统。",
		},
		{
			name: "demo_timeout",
			label: "超时演练",
			description: "在内存中触发可恢复的工具级超时，用于观察异常事件和 Agent 恢复。",
		},
		{
			name: "demo_dependency_failure",
			label: "依赖故障",
			description: "模拟只读上游服务返回 503，用于观察降级回答和异常收口。",
		},
		{
			name: "demo_dependency_retry",
			label: "依赖重试",
			description: "模拟只读上游首次返回 503，并在工具内部有界重试一次后成功。",
		},
	].map((tool) => Object.freeze(tool)),
);

export const DEMO_TOOL_NAMES = Object.freeze(DEMO_TOOL_CATALOG.map((tool) => tool.name));

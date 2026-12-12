import { HarnessToolDefinition } from '../../engine/translator.ts';

export interface ToolResult {
    success: boolean;
    output: string;
    error?: string;
}

export const schema: HarnessToolDefinition = {
    name: 'web_fetch',
    description: 'Fetch a live web page (HTTP/HTTPS) and extract clean Markdown-like text, page title, meta description, headings, and key links. Truncates output safely for local 16k context windows.',
    type: 'tool',
    parameters: {
        url: {
            type: 'string',
            description: 'The full HTTP or HTTPS URL to fetch (e.g., https://lagginglogic.com).',
            required: true
        },
        max_chars: {
            type: 'number',
            description: 'Optional maximum output characters (default: 9000, max: 14000).',
            required: false
        }
    },
    handler_type: 'typescript'
};

function decodeEntities(text: string): string {
    return text
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/g, "'");
}

function htmlToCleanMarkdown(html: string): string {
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const metaDescMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)
        || html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i);

    let body = html
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
        .replace(/<svg[\s\S]*?<\/svg>/gi, '')
        .replace(/<!--[\s\S]*?-->/g, '');

    body = body
        .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '\n# $1\n')
        .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '\n## $1\n')
        .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '\n### $1\n')
        .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1')
        .replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)')
        .replace(/<(p|div|section|article|br|tr)[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, ' ');

    body = decodeEntities(body)
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    const headerLines: string[] = [];
    if (titleMatch) headerLines.push(`TITLE: ${decodeEntities(titleMatch[1]).trim()}`);
    if (metaDescMatch) headerLines.push(`META DESCRIPTION: ${decodeEntities(metaDescMatch[1]).trim()}`);

    return headerLines.length > 0
        ? `${headerLines.join('\n')}\n\n---\n\n${body}`
        : body;
}

function buildFallbackUrls(urlStr: string): string[] {
    const urls = [urlStr];
    try {
        const parsed = new URL(urlStr);
        if (!parsed.hostname.startsWith('www.')) {
            const withWww = new URL(urlStr);
            withWww.hostname = `www.${parsed.hostname}`;
            urls.push(withWww.toString());
        }
        if (parsed.protocol === 'https:') {
            const httpUrl = new URL(urlStr);
            httpUrl.protocol = 'http:';
            urls.push(httpUrl.toString());
        }
    } catch {
        // ignore URL parse issues
    }
    return urls;
}

function formatError(err: any): string {
    const cause = err?.cause;
    if (cause) {
        const code = cause.code ? `${cause.code}: ` : '';
        return `${err.message || 'fetch failed'} (${code}${cause.message || String(cause)})`;
    }
    return err?.message || String(err);
}

export async function execute(payload: Record<string, any>): Promise<ToolResult> {
    const url = payload?.url;
    if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
        return {
            success: false,
            output: '',
            error: 'Invalid or missing "url". Must start with http:// or https://.'
        };
    }

    const maxChars = Math.min(Math.max(Number(payload.max_chars) || 9000, 1000), 14000);
    const candidates = buildFallbackUrls(url);
    const errors: string[] = [];

    for (const candidate of candidates) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);

        try {
            const res = await fetch(candidate, {
                method: 'GET',
                redirect: 'follow',
                signal: controller.signal,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                    'Accept': 'text/html,application/xhtml+xml,application/xml,application/json,text/plain;q=0.9,*/*;q=0.8'
                }
            });

            const contentType = res.headers.get('content-type') || '';
            const rawText = await res.text();
            clearTimeout(timeout);

            if (!res.ok) {
                return {
                    success: false,
                    output: '',
                    error: `HTTP ${res.status} fetching ${candidate}: ${rawText.slice(0, 300)}`
                };
            }

            let formatted = contentType.includes('text/html')
                ? htmlToCleanMarkdown(rawText)
                : rawText.trim();

            if (formatted.length > maxChars) {
                formatted = formatted.slice(0, maxChars) + `\n\n...[TRUNCATED AT ${maxChars} CHARS]`;
            }

            return {
                success: true,
                output: `URL: ${res.url}\nSTATUS: ${res.status}\n\n${formatted}`
            };
        } catch (err: any) {
            clearTimeout(timeout);
            errors.push(`${candidate} -> ${formatError(err)}`);
        }
    }

    return {
        success: false,
        output: '',
        error: `web_fetch failed: ${errors.join(' | ')}`
    };
}

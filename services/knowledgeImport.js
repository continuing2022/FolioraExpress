const dns = require("node:dns").promises;
const http = require("node:http");
const https = require("node:https");
const { BlockList, isIP } = require("node:net");
const { Parser } = require("htmlparser2");
const { parseFile, invalid, MAX_FILE_BYTES } = require("./attachmentParser");
const { abortable } = require("../utils/cancellation");

const MAX_TEXT_LENGTH = 40000;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const FILE_EXTENSION = /\.(?:pdf|docx|md|txt)$/i;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const BLOCK_TAGS = new Set(["article", "blockquote", "br", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "main", "p", "pre", "section", "table", "td", "th", "tr"]);
const HIDDEN_TAGS = new Set(["aside", "button", "canvas", "footer", "form", "header", "iframe", "nav", "noscript", "script", "style", "svg", "template"]);

const blockedIpv4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
]) blockedIpv4.addSubnet(network, prefix);

const globallyRoutableIpv6 = new BlockList();
globallyRoutableIpv6.addSubnet("2000::", 3, "ipv6");
const blockedIpv6 = new BlockList();
for (const [network, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
]) blockedIpv6.addSubnet(network, prefix, "ipv6");

function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !blockedIpv4.check(address);
  return family === 6 && globallyRoutableIpv6.check(address, "ipv6") && !blockedIpv6.check(address, "ipv6");
}

function parseUrl(value, base) {
  let url;
  if (typeof value !== "string" || !value.trim() || value.length > 2048) {
    throw invalid("请输入有效的公开网页或文件链接");
  }
  try { url = new URL(value.trim(), base); }
  catch { throw invalid("请输入有效的公开网页或文件链接"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) {
    throw invalid("仅支持使用默认端口且无需登录的公开 HTTP 或 HTTPS 链接");
  }
  url.hash = "";
  if (url.href.length > 2048) throw invalid("链接不能超过 2048 个字符");
  return url;
}

async function resolveAddress(url, signal) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  const records = family ? [{ address: host, family }] : await abortable(dns.lookup(host, { all: true }), signal);
  if (!records.length || records.some(({ address }) => !isPublicAddress(address))) {
    throw invalid("链接必须指向公网地址");
  }
  return records[0];
}

function download(url, { address, family }, signal) {
  const client = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const request = client.get(url, {
      agent: false,
      family,
      signal,
      // Use the checked address for the socket while keeping the original hostname for TLS.
      lookup(_host, options, done) {
        if (options.all) return done(null, [{ address, family }]);
        done(null, address, family);
      },
      headers: {
        "User-Agent": "CuproAgent-KnowledgeImport/1.0",
        Accept: "text/html, application/pdf, text/plain, text/markdown, application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "Accept-Encoding": "identity",
      },
    }, (response) => {
      response.once("error", reject);
      if (REDIRECTS.has(response.statusCode)) {
        response.destroy();
        return resolve({ redirect: response.headers.location ?? "" });
      }
      if (response.statusCode < 200 || response.statusCode >= 300 || response.statusCode === 206) {
        response.destroy();
        return reject(invalid("链接无法读取，请确认资料已公开"));
      }
      if (response.headers["content-encoding"] && response.headers["content-encoding"].toLowerCase() !== "identity") {
        response.destroy();
        return reject(invalid("链接返回了无法读取的压缩内容，请下载文件后上传"));
      }
      const typeHeader = response.headers["content-type"] || "";
      const mimeType = typeHeader.split(";")[0].trim().toLowerCase();
      const limit = mimeType === "text/html" || mimeType === "application/xhtml+xml" ? MAX_HTML_BYTES : MAX_FILE_BYTES;
      if (Number(response.headers["content-length"]) > limit) {
        response.destroy();
        return reject(invalid("链接内容过大，请下载并拆分后上传", 413));
      }
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > limit) {
          response.destroy(invalid("链接内容过大，请下载并拆分后上传", 413));
          return;
        }
        chunks.push(chunk);
      });
      response.once("end", () => resolve({ body: Buffer.concat(chunks), mimeType, typeHeader }));
    });
    request.once("error", reject);
  });
}

function readHtml(html) {
  let title = "";
  let body = "";
  let main = "";
  let hiddenDepth = 0;
  let mainDepth = 0;
  let inTitle = false;
  const append = (text) => {
    body += text;
    if (mainDepth) main += text;
  };
  const parser = new Parser({
    onopentag(name, attrs) {
      if (hiddenDepth || HIDDEN_TAGS.has(name) || Object.hasOwn(attrs, "hidden") || attrs["aria-hidden"] === "true") {
        hiddenDepth += 1;
        return;
      }
      if (name === "title") inTitle = true;
      if (name === "main" || name === "article") mainDepth += 1;
      if (BLOCK_TAGS.has(name)) append("\n");
    },
    ontext(text) {
      if (hiddenDepth) return;
      const normalized = text.replace(/\s+/g, " ");
      if (inTitle) {
        if (title.length < 255) title += normalized.slice(0, 255 - title.length);
      } else {
        append(normalized);
      }
    },
    onclosetag(name) {
      if (hiddenDepth) {
        hiddenDepth -= 1;
        return;
      }
      if (name === "title") inTitle = false;
      if (BLOCK_TAGS.has(name)) append("\n");
      if (name === "main" || name === "article") mainDepth -= 1;
    },
  });
  parser.end(html);
  return { title, text: cleanText(main) || cleanText(body) };
}

function cleanText(text) {
  return text.replace(/[^\S\n]+/g, " ").replace(/ *\n */g, "\n").replace(/\n+/g, "\n").trim();
}

async function importFile(file) {
  if (!file || !FILE_EXTENSION.test(file.originalname || "")) {
    throw invalid("请选择 PDF、Word (.docx)、Markdown 或 TXT 文件");
  }
  const { name, text } = await parseFile(file);
  return { kind: "file", name, content: text, url: null };
}

async function extractLink({ url, mimeType, typeHeader, body }, sourceUrl) {
  let name = url.pathname.split("/").pop() || url.hostname;
  try { name = decodeURIComponent(name); } catch {}
  const binaryExtensions = {
    "application/pdf": ".pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  };
  const extension = binaryExtensions[mimeType];
  if (extension || ((!mimeType || mimeType === "application/octet-stream") && FILE_EXTENSION.test(name))) {
    const filename = extension && !name.toLowerCase().endsWith(extension)
      ? name.slice(0, 255 - extension.length) + extension
      : name;
    const file = await importFile({ originalname: filename, buffer: body });
    return { ...file, kind: "url", url: sourceUrl };
  }
  const isHtml = mimeType === "text/html" || mimeType === "application/xhtml+xml";
  if (!isHtml && mimeType !== "text/plain" && mimeType !== "text/markdown") {
    throw invalid("链接需指向公开网页、PDF、Word、Markdown 或 TXT");
  }
  let text;
  try {
    const charset = /charset\s*=\s*["']?([\w.-]+)/i.exec(typeHeader)?.[1] || "utf-8";
    text = new TextDecoder(charset, { fatal: true }).decode(body);
  } catch {
    throw invalid("链接的文本编码无法读取，请下载后转为 UTF-8 再上传");
  }
  if (isHtml) {
    const page = readHtml(text);
    name = page.title.trim() || name;
    text = page.text;
  }
  const content = text.trim();
  if (!content || content.includes("\0")) throw invalid("链接中没有可导入的文字");
  if (content.length > MAX_TEXT_LENGTH) throw invalid("资料文字超过 40000 字符，请拆分后上传");
  name = name.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 255) || url.hostname;
  return { kind: "url", name, url: sourceUrl, content };
}

async function importLink(value) {
  let url = parseUrl(value);
  const sourceUrl = url.href;
  const signal = AbortSignal.timeout(12000);
  try {
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      const address = await resolveAddress(url, signal);
      const result = await download(url, address, signal);
      if (result.redirect === undefined) return await extractLink({ ...result, url }, sourceUrl);
      url = parseUrl(result.redirect, url);
    }
    throw invalid("链接重定向次数过多");
  } catch (error) {
    if (error.statusCode) throw error;
    if (signal.aborted) throw invalid("读取链接超时，请稍后重试", 504);
    throw invalid("无法连接此链接，请确认链接可公开访问");
  }
}

module.exports = { importFile, importLink };

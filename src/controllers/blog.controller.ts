import { Request, Response } from 'express';
import { Blog, IBlogTranslation } from '../models/Blog';
import { normalizeLangCode } from '../utils/lang';
import { sanitizeBlogHtml } from '../utils/htmlSanitizer';

function resolveTranslation(doc: any, lang: string): IBlogTranslation {
  const translations = doc?.translations;
  if (!translations || typeof translations !== 'object') return {};
  return (
    translations[lang] ||
    translations[lang.toLowerCase()] ||
    translations['en'] ||
    {}
  );
}

function mapBlogListItem(doc: any, lang: string) {
  const tr = resolveTranslation(doc, lang);
  const faqs = Array.isArray(tr.faqs) && tr.faqs.length > 0 ? tr.faqs : doc.faqs || [];

  return {
    id: String(doc._id),
    slug: doc.slug,
    title: tr.title || doc.title,
    excerpt: tr.excerpt || doc.excerpt || '',
    category: doc.category || 'Guides',
    tags: Array.isArray(doc.tags) ? doc.tags : [],
    coverImageUrl: doc.coverImageUrl || null,
    coverImageAlt: tr.coverImageAlt || doc.coverImageAlt || null,
    authorName: doc.authorName || 'ChildProtect Team',
    publishedAt: doc.publishedAt ? new Date(doc.publishedAt).toISOString() : '',
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
    readMinutes: Number(doc.readMinutes || 5),
    seoTitle: tr.seoTitle || doc.seoTitle || null,
    seoDescription: tr.seoDescription || doc.seoDescription || null,
    isFeatured: Boolean(doc.isFeatured),
    viewsCount: Number(doc.viewsCount || 0),
    faqs,
  };
}

export const getPublicBlogs = async (req: Request, res: Response) => {
  try {
    const lang = normalizeLangCode(
      req.query.lang || req.headers['accept-language'] || 'en'
    );
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const page = Math.max(1, Number(req.query.page) || 1);
    const category = typeof req.query.category === 'string' ? req.query.category.trim() : '';

    const filter: Record<string, any> = { status: 'published' };
    if (category) {
      filter.category = category;
    }

    const skip = (page - 1) * limit;

    const [docs, total] = await Promise.all([
      Blog.find(filter)
        .select('-contentHtml -translations.contentHtml')
        .sort({ isFeatured: -1, publishedAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Blog.countDocuments(filter),
    ]);

    const blogs = docs.map((d) => mapBlogListItem(d, lang));
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return res.json({
      success: true,
      blogs,
      total,
      page,
      totalPages,
    });
  } catch (err: any) {
    console.error('[BlogController] getPublicBlogs error:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Failed to load blogs' });
  }
};

export const getPublicBlogSlugs = async (_req: Request, res: Response) => {
  try {
    const docs = await Blog.find({ status: 'published' })
      .select('slug updatedAt publishedAt')
      .sort({ publishedAt: -1 })
      .lean();

    const slugs = docs.map((d: any) => ({
      slug: d.slug,
      updatedAt: d.updatedAt ? new Date(d.updatedAt).toISOString() : null,
      publishedAt: d.publishedAt ? new Date(d.publishedAt).toISOString() : null,
    }));

    return res.json({ success: true, slugs });
  } catch (err: any) {
    console.error('[BlogController] getPublicBlogSlugs error:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Failed to load blog slugs' });
  }
};

export const getPublicBlogBySlug = async (req: Request, res: Response) => {
  try {
    const slug = String(req.params.slug || '').trim().toLowerCase();
    if (!slug) {
      return res.status(404).json({ success: false, error: 'Blog post not found' });
    }

    const lang = normalizeLangCode(
      req.query.lang || req.headers['accept-language'] || 'en'
    );

    const doc: any = await Blog.findOne({ slug, status: 'published' }).lean();
    if (!doc) {
      return res.status(404).json({ success: false, error: 'Blog post not found' });
    }

    // Non-blocking view counter increment
    Blog.updateOne({ _id: doc._id }, { $inc: { viewsCount: 1 } }).catch(() => {});

    const tr = resolveTranslation(doc, lang);
    const rawHtml = tr.contentHtml || doc.contentHtml || '';

    const blog = {
      ...mapBlogListItem(doc, lang),
      contentHtml: sanitizeBlogHtml(rawHtml),
    };

    return res.json({ success: true, blog });
  } catch (err: any) {
    console.error('[BlogController] getPublicBlogBySlug error:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Failed to load blog post' });
  }
};

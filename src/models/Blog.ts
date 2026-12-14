import mongoose, { Schema, Document } from 'mongoose';

export interface IBlogFaq {
  question: string;
  answer: string;
}

export interface IBlogTranslation {
  title?: string;
  excerpt?: string;
  contentHtml?: string;
  seoTitle?: string;
  seoDescription?: string;
  coverImageAlt?: string;
  faqs?: IBlogFaq[];
}

export interface IBlog extends Document {
  slug: string;
  status: 'draft' | 'published';
  title: string;
  excerpt: string;
  contentHtml: string;
  category: string;
  tags: string[];
  coverImageUrl?: string | null;
  coverImageAlt?: string | null;
  authorName: string;
  publishedAt: Date;
  readMinutes: number;
  seoTitle?: string | null;
  seoDescription?: string | null;
  isFeatured: boolean;
  viewsCount: number;
  faqs: IBlogFaq[];
  translations: Record<string, IBlogTranslation>;
  createdAt: Date;
  updatedAt: Date;
}

const BlogFaqSchema = new Schema<IBlogFaq>(
  {
    question: { type: String, required: true, trim: true },
    answer: { type: String, required: true, trim: true },
  },
  { _id: false }
);

const BlogSchema = new Schema<IBlog>(
  {
    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    status: {
      type: String,
      enum: ['draft', 'published'],
      default: 'published',
      index: true,
    },
    title: { type: String, required: true, trim: true },
    excerpt: { type: String, default: '', trim: true },
    contentHtml: { type: String, required: true },
    category: { type: String, default: 'Guides', trim: true, index: true },
    tags: { type: [String], default: [] },
    coverImageUrl: { type: String, default: null },
    coverImageAlt: { type: String, default: null },
    authorName: { type: String, default: 'ChildProtect Team', trim: true },
    publishedAt: { type: Date, default: Date.now, index: true },
    readMinutes: { type: Number, default: 5, min: 1 },
    seoTitle: { type: String, default: null, trim: true },
    seoDescription: { type: String, default: null, trim: true },
    isFeatured: { type: Boolean, default: false, index: true },
    viewsCount: { type: Number, default: 0, min: 0 },
    faqs: { type: [BlogFaqSchema], default: [] },
    translations: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

BlogSchema.index({ status: 1, isFeatured: -1, publishedAt: -1 });

export const Blog = mongoose.model<IBlog>('Blog', BlogSchema);

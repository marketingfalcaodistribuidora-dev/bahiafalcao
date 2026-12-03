import type { MetadataRoute } from "next";
import { images } from "@/lib/images";
import { site } from "@/lib/site";

export default function sitemap(): MetadataRoute.Sitemap {
  return [
    {
      url: site.url,
      lastModified: new Date(),
      changeFrequency: "monthly",
      priority: 1,
      images: [`${site.url}${images.fachada.src}`, `${site.url}${images.interior.src}`],
    },
  ];
}

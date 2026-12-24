import { getLocale } from '../i18n/locale';

// Auto-name new empty projects with a generated adjective/noun combination.
const PROJECT_NAME_WORDS = {
  zh: [
    ['流光', '静默', '暖阳', '深蓝', '轻盈', '锋利', '柔和', '斑斓', '清冽', '灼热', '朦胧', '澄澈'],
    ['序曲', '航迹', '棱镜', '潮汐', '织机', '回响', '飞羽', '砂丘', '苔原', '穹顶', '流域', '星图'],
  ],
  en: [
    ['Flowing', 'Silent', 'Sunlit', 'Deep Blue', 'Light', 'Sharp', 'Soft', 'Vivid', 'Crisp', 'Glowing', 'Misty', 'Clear'],
    ['Overture', 'Wake', 'Prism', 'Tide', 'Loom', 'Echo', 'Feather', 'Dune', 'Tundra', 'Dome', 'River', 'Star Map'],
  ],
};
/** A name for a new project, in the language of whoever creates it; from then on it is that project's name. */
export function randomProjectName(): string {
  const chinese = getLocale() === 'zh';
  const words = PROJECT_NAME_WORDS[chinese ? 'zh' : 'en'];
  return words.map((list) => list[Math.floor(Math.random() * list.length)]).join(chinese ? '' : ' ');
}

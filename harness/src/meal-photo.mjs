import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const names = '苹果派 烤排骨 果仁蜜饼 生牛肉薄片 牛肉塔塔 甜菜沙拉 法式炸面饼 韩式拌饭 面包布丁 早餐卷饼 意式烤面包 凯撒沙拉 意式奶油卷 番茄芝士沙拉 胡萝卜蛋糕 柑橘腌鱼 芝士蛋糕 芝士拼盘 咖喱鸡 鸡肉芝士饼 鸡翅 巧克力蛋糕 巧克力慕斯 西班牙油条 蛤蜊浓汤 总汇三明治 蟹肉饼 焦糖布丁 法式煎蛋三明治 纸杯蛋糕 酿蛋 甜甜圈 饺子 毛豆 班尼迪克蛋 法式蜗牛 炸鹰嘴豆丸 菲力牛排 炸鱼薯条 鹅肝 薯条 法式洋葱汤 法式吐司 炸鱿鱼 炒饭 冻酸奶 蒜香面包 意式薯团 希腊沙拉 烤芝士三明治 烤三文鱼 牛油果酱 煎饺 汉堡 酸辣汤 热狗 墨西哥煎蛋 鹰嘴豆泥 冰淇淋 千层面 龙虾浓汤 龙虾卷 芝士通心粉 马卡龙 味噌汤 青口贝 墨西哥玉米片 煎蛋卷 炸洋葱圈 生蚝 泰式炒河粉 西班牙海鲜饭 松饼 意式奶冻 北京烤鸭 越南河粉 披萨 猪排 肉汁芝士薯条 烤肋眼牛排 手撕猪肉三明治 拉面 意式夹馅面 红丝绒蛋糕 意式烩饭 咖喱角 刺身 扇贝 海藻沙拉 虾配玉米糊 肉酱意面 培根蛋酱意面 春卷 牛排 草莓奶油蛋糕 寿司 墨西哥塔可 章鱼烧 提拉米苏 金枪鱼塔塔 华夫饼'.split(' ');
const require = createRequire(import.meta.url);
const model = new URL('../../runtime/meal/swin.onnx', import.meta.url);
const modelRequire = createRequire(model);
let session, pending = 0;

export async function recognizeMeal({jpeg} = {}) {
  const invalid = () => Object.assign(Error('请上传清晰的餐照'), {status:400});
  if (typeof jpeg !== 'string' || jpeg.length > 60000 || !jpeg.startsWith('/9j/')) throw invalid();
  if (pending >= 4) throw Object.assign(Error('餐照识别繁忙，请稍后重试'), {status:429});
  pending++;
  try {
    const sharp = require('sharp');
    let rgb;
    try {
      const input = sharp(Buffer.from(jpeg,'base64'), {limitInputPixels:1024*1024});
      if ((await input.metadata()).format !== 'jpeg') throw invalid();
      rgb = await input.resize(224,224,{fit:'fill',kernel:'cubic'})
        .toColourspace('srgb').removeAlpha().raw().toBuffer();
    } catch { throw invalid(); }
    const ort = modelRequire('onnxruntime-node');
    session ??= ort.InferenceSession.create(fileURLToPath(model),{intraOpNumThreads:2,interOpNumThreads:1})
      .catch(error=>{session=undefined;throw error});
    const network = await session;
    const plane = 224*224, data = new Float32Array(plane*3);
    const mean=[0.485,0.456,0.406], std=[0.229,0.224,0.225];
    for (let c=0;c<3;c++) for (let i=0;i<plane;i++) data[c*plane+i]=(rgb[3*i+c]/255-mean[c])/std[c];
    const result = await network.run({[network.inputNames[0]]:new ort.Tensor('float32',data,[1,3,224,224])});
    const scores = result[network.outputNames[0]].data;
    if (scores.length !== names.length) throw Error('餐照模型标签不匹配');
    return {candidates:Array.from(scores,(score,index)=>({score,name:names[index]}))
      .sort((a,b)=>b.score-a.score).slice(0,3).map(row=>row.name)};
  } finally { pending--; }
}

export async function mealThumbnail(jpeg) {
  try {
    if(typeof jpeg!=='string'||jpeg.length>60000||!jpeg.startsWith('/9j/')) throw Error();
    return await require('sharp')(Buffer.from(jpeg,'base64'),{limitInputPixels:1024*1024})
      .resize(512,512,{fit:'inside',withoutEnlargement:true}).jpeg({quality:78}).toBuffer();
  } catch {throw Object.assign(Error('请重新上传餐照'),{status:400});}
}

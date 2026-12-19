/* Build the display order without changing project.pages, media refs or SE settings. */
(function(){
'use strict';
const EXPECTED_KEYS=['strong:A','strong:C','flexible:A','flexible:B','flexible:C','flexible:D','mixed:AB','mixed:AC','mixed:AD','mixed:BC','mixed:BD','mixed:CD','scattered:scattered'];
function routeKey(result){return result.kind+':'+result.key;}
function buildRoute(project, answers, resultFor){
 const original=project.pages;
 const end=original.find(p=>p.id==='page_038'&&p.type==='ending');
 const resultPage=original.find(p=>p.id==='result'&&p.type==='result');
 if(!end||!resultPage)throw new Error('Original ending or result page is missing');
 const key=routeKey(resultFor(project,answers));
 const branch=window.MANNEQUIN_EPILOGUES?.byResult?.[key];
 if(!branch||!Array.isArray(branch.pages)||!branch.pages.length)throw new Error('Epilogue not found: '+key);
 // Avoid modifying the original page array; retain every original page object as-is.
 const main=original.filter(p=>p.id!==end.id&&p.id!==resultPage.id);
 return [...main,resultPage,...branch.pages.filter((p,i)=>i===0||p.enabled!==false).map(p=>({...p,isEpilogue:true})),end];
}
window.MannequinEpilogues={buildRoute,routeKey,EXPECTED_KEYS};
})();

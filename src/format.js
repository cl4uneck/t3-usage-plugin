export const num=n=>Math.round(n).toLocaleString('ru-RU')
export const compact=n=>n>=1e6?(n/1e6).toFixed(2).replace('.',',')+' млн':n>=1000?Math.round(n/1000)+' тыс.':num(n)

export const pct=n=>Number(n.toFixed(1))+'%'

export const palette=['#a99afa','#56cfbb','#efae6b','#72afff','#d08dbc','#809594']

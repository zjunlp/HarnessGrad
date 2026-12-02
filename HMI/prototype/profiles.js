/* Numerical input examples published by the TEOS-10 GSW toolbox. */
const CASTS = {
    reference: {
        name: "参考剖面", id: "GSW-REF", source: "https://teos-10.org/pubs/gsw/html/gsw_SA_CT_interp.html",
        pressures: [10, 50, 125, 250, 600, 1000],
        CT: [28.7856, 28.4329, 22.8103, 10.2600, 6.8863, 4.4036],
        SA: [34.7118, 34.8915, 35.0256, 34.8472, 34.7366, 34.7324]
    },
    perturbed: {
        name: "低盐扰动示例", id: "GSW-QC", source: "https://www.teos-10.org/pubs/gsw/html/gsw_stabilise_SA_CT.html",
        pressures: [10, 50, 125, 250, 600, 1000],
        CT: [28.7856, 28.4329, 22.8103, 10.2600, 6.8863, 4.4036],
        SA: [34.7118, 34.8915, 35.0256, 31.0472, 34.7366, 34.7324]
    }
};
